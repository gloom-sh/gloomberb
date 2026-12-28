import type { CreditDocumentsPayload, CreditFact, CreditHeadroom, CreditInstrument, CreditMaturityBucket, CreditScreenRow, CreditValue } from "../../../../api-client/credit-documents";
import type { DataTableColumn, StatItem } from "../../../../components";
import { scalarPoint, staticSeries } from "../../../../components/chart/static/series";
import { dropColumnsToFit } from "../../../../components/ui/table-layout";
import type { ResolvedSeries } from "../../../../time-series/types";
import { MISSING_VALUE, displayWidth, formatCompact } from "../../../../utils/format";

export const CREDIT_TABS = [{ value: "capital", label: "Capital" }, { value: "covenants", label: "Covenants" }, { value: "maturities", label: "Maturities" }, { value: "screen", label: "Screen" }] as const;
export type CreditTab = typeof CREDIT_TABS[number]["value"];
export const creditTab = (value: unknown): CreditTab => CREDIT_TABS.find((tab) => tab.value === value)?.value ?? "capital";
/** `maintenance_covenant` and `adjustmentReason` both read as words. */
export const fieldLabel = (field: string) => field.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, (_, a: string, b: string) => `${a} ${b.toLowerCase()}`).replace(/^./, (value) => value.toUpperCase());
/** The one placeholder for a value the documents do not support. */
export const NO_VALUE = MISSING_VALUE;
export const sentence = (value: string) => value.replace(/^./, (first) => first.toUpperCase());
export const creditAmount = (value: number | null | undefined): string => value == null ? NO_VALUE : new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }).format(value);
/** An amount in a table's column, its decimals kept so the column lines up: 960.33M over 5.50B. */
export const creditFigure = (value: number | null | undefined): string => value == null ? NO_VALUE : formatCompact(value, { fixedDecimals: true });
export const creditPercent = (value: number | null | undefined): string => value == null ? NO_VALUE : `${value.toFixed(1)}%`;
function creditValue(value: CreditValue): string {
  if (value === null) return "Not disclosed";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.map(creditValue).join("; ");
  if (typeof value === "object") return Object.entries(value).filter(([, item]) => item !== null).map(([name, item]) => `${fieldLabel(name)}: ${creditValue(item)}`).join(" · ");
  return String(value);
}
type Fields = { [key: string]: CreditValue };
const fields = (value: CreditValue | undefined): Fields | null => value && typeof value === "object" && !Array.isArray(value) ? value : null;
const words = (value: CreditValue | undefined) => typeof value === "string" && value.trim() ? value.trim() : null;
const finite = (value: CreditValue | undefined) => typeof value === "number" && Number.isFinite(value) ? value : null;
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
export const comparatorSymbol = (comparator: CreditValue | undefined, inclusive?: CreditValue) =>
  comparator === "maximum" ? inclusive === false ? "<" : "≤" : comparator === "minimum" ? inclusive === false ? ">" : "≥" : "";
const unitSuffix = (unit: string | null) => unit === "percent" || unit === "%" ? "%" : unit === "bps" ? "bp" : unit === "ratio" || unit === "times" ? "x" : "";

/** One line for a structured term, so a table cell reads as the term and not as its keys. */
function structuredSummary(fact: CreditFact): string | null {
  const value = fields(fact.value);
  if (!value) return null;
  const metric = words(value.metric);
  switch (fact.field) {
    case "maintenance_covenant": {
      const threshold = finite(value.threshold);
      return metric && threshold !== null ? [sentence(metric), comparatorSymbol(value.comparator, value.inclusive), `${threshold}${unitSuffix(fact.unit)}`].filter(Boolean).join(" ") : null;
    }
    case "reported_metric": {
      const reported = finite(value.value);
      return metric && reported !== null ? `${sentence(metric)} ${reported}${unitSuffix(fact.unit)}${words(value.periodEnd) ? ` at ${value.periodEnd}` : ""}` : null;
    }
    case "springing_maturity": return words(value.date) ? [value.date, words(value.condition)].filter(Boolean).join(" · ") : null;
    case "change_of_control": {
      const put = finite(value.putPercent);
      return [put === null ? null : `Put at ${put}%`, words(value.trigger)].filter(Boolean).join(" · ") || null;
    }
  }
  const low = finite(value.minimum), high = finite(value.maximum);
  return low !== null && high !== null ? [`${low}–${high}${unitSuffix(fact.unit)}`, words(value.condition)].filter(Boolean).join(" · ") : null;
}
const VALUE_KINDS = new Set(["text", "date"]);
export function factValue(fact: CreditFact): string {
  if (typeof fact.value === "number" && ["percent", "%"].includes(fact.unit ?? "")) return `${fact.value}%`;
  const summary = structuredSummary(fact);
  if (summary) return summary;
  const value = typeof fact.value === "number" && fact.currency ? creditAmount(fact.value) : typeof fact.value === "string" ? sentence(fact.value) : creditValue(fact.value);
  // `text` and `date` say what kind of value a fact holds, not what it is measured in.
  return [value, fact.currency ?? (fact.unit && !VALUE_KINDS.has(fact.unit) ? fact.unit : null)].filter(Boolean).join(" ");
}

export interface CreditTermField { label: string; value: string; detail?: string }
/** A covenant rule as its parts; the definition and the reason it cannot be computed read as prose. */
export function covenantTerms(fact: CreditFact): { fields: CreditTermField[]; definition: string | null; reason: string | null } | null {
  const rule = fields(fact.value);
  if (fact.field !== "maintenance_covenant" || !rule) return null;
  const threshold = finite(rule.threshold);
  const steps = Array.isArray(rule.stepDowns) ? rule.stepDowns.flatMap((step) => {
    const entry = fields(step), date = words(entry?.date), level = finite(entry?.threshold);
    return date && level !== null ? [`${comparatorSymbol(rule.comparator, rule.inclusive)} ${covenantNumber(level, fact)} from ${date}`] : [];
  }) : [];
  const numerator = words(rule.numeratorMetric), denominator = words(rule.denominatorMetric);
  const rows: Array<CreditTermField | null> = [
    words(rule.metric) ? { label: "Metric", value: sentence(words(rule.metric)!) } : null,
    threshold === null ? null : { label: "Threshold", value: `${comparatorSymbol(rule.comparator, rule.inclusive)} ${covenantNumber(threshold, fact)}`.trim(),
      detail: [words(rule.comparator), rule.inclusive === false ? "strict" : null].filter(Boolean).join(", ") || undefined },
    numerator && denominator ? { label: "Ratio", value: `${sentence(numerator)} / ${denominator}` } : null,
    { label: "Test date", value: words(rule.testDate) ?? NO_VALUE, detail: words(rule.frequency) ?? undefined },
    words(rule.scope) ? { label: "Scope", value: sentence(words(rule.scope)!) } : null,
    steps.length ? { label: "Step-downs", value: steps.join("; ") } : null,
    typeof rule.springing === "boolean" ? { label: "Springing", value: rule.springing ? "Yes" : "No" } : null,
    rule.computable === false ? { label: "Headroom", value: "Not computable" } : null,
  ];
  const definition = words(rule.definition);
  return { fields: rows.filter((row): row is CreditTermField => !!row), definition: definition && sentence(definition), reason: rule.computable === false ? words(rule.adjustmentReason) : null };
}
/** Any other structured value, one labelled row per disclosed key. */
export function structuredFields(fact: CreditFact): CreditTermField[] | null {
  const value = fields(fact.value);
  return value ? Object.entries(value).filter(([, item]) => item !== null && !(Array.isArray(item) && !item.length))
    .map(([name, item]) => ({ label: fieldLabel(name), value: typeof item === "string" ? sentence(item) : creditValue(item) })) : null;
}

function instrumentFact(row: CreditInstrument, field: string): CreditFact | undefined {
  return row.facts.find((fact) => fact.field === field);
}
const CLOSED = new Set(["repaid", "redeemed", "terminated", "cancelled", "matured"]);
export const isClosed = (row: Pick<CreditInstrument, "lifecycle">) => !!row.lifecycle && CLOSED.has(row.lifecycle);
/** What is owed now: a revolver's drawn balance, otherwise outstanding principal. */
export const instrumentOutstanding = (row: CreditInstrument) => row.drawn ?? row.principal;
/** A margin in basis points, from the unit the filing states it in; null when the unit does not say. */
function marginBasisPoints(margin: CreditFact): number | null {
  const value = finite(margin.value);
  if (value === null) return null;
  if (margin.unit === "bps" || margin.unit === "bp") return value;
  return margin.unit === "percent" || margin.unit === "%" ? Number((value * 100).toFixed(2)) : null;
}
/** SOFR is written `S`, as a floating spread is quoted; any other named base keeps its name. */
const baseLabel = (reference: string) => /\bSOFR\b/i.test(reference) ? "S" : reference;
/** Words that make a line's rate float, where a name's percent is a margin or a floor, never a coupon. */
const FLOATING_NAME = /\b(?:floating|float|frn|sofr|libor|euribor|sonia|estr|term rate|variable|reset)\b|\+/i;
/** A rate a note's name states (`3.500% Notes due 2027`, `6 7/8% Senior Notes`): its whole, decimal and fraction parts. */
const NAMED_COUPON = /(?:^|[\s(])(\d{1,2})(?:\.(\d{1,4}))?(?:\s+(\d)\/(\d{1,2}))?\s?%/;
/**
 * The coupon a fixed-rate note's name states, when the filing gave none as a
 * fact, with the decimals the name writes it in; null for a floating line or
 * a name with no rate in it.
 */
function namedCoupon(name: string): { value: number; digits: number } | null {
  if (FLOATING_NAME.test(name)) return null;
  const match = NAMED_COUPON.exec(name);
  if (!match) return null;
  const decimals = match[2] ?? "";
  const fraction = match[3] && match[4] ? Number(match[3]) / Number(match[4]) : 0;
  const value = Number(match[1]) + (decimals ? Number(`0.${decimals}`) : 0) + fraction;
  const digits = fraction ? String(fraction).split(".")[1]?.length ?? 0 : decimals.length;
  return Number.isFinite(value) && value > 0 && value < 30 ? { value, digits: Math.min(3, digits) } : null;
}
/** A coupon as a number of percent and the decimals it is stated in: the filing's fact, else the rate the note's name states. */
function couponReading(row: CreditInstrument): { value: number; digits: number } | null {
  const coupon = instrumentFact(row, "coupon");
  if (coupon) {
    const stated = typeof coupon.value === "number" && Number.isFinite(coupon.value) && ["percent", "%"].includes(coupon.unit ?? "");
    return stated ? { value: coupon.value as number, digits: String(coupon.value).split(".")[1]?.length ?? 0 } : null;
  }
  return instrumentFact(row, "margin") || instrumentFact(row, "reference_rate") ? null : namedCoupon(row.name);
}
const couponDigitsByData = new WeakMap<object, number>();
/**
 * The decimals a column of coupons shares: the finest any states, at most
 * three, so 4.400% sits over 7.087% as the notes' own names write them.
 */
function couponDigits(data: Pick<CreditDocumentsPayload, "instruments">): number {
  const known = couponDigitsByData.get(data);
  if (known !== undefined) return known;
  const digits = Math.min(3, Math.max(0, ...data.instruments.map((row) => couponReading(row)?.digits ?? 0)));
  couponDigitsByData.set(data, digits);
  return digits;
}
/**
 * A fixed coupon as its percentage, in the decimals its column shares; a
 * floating line's rate is its margin. A note the filing gave no coupon for
 * reads the one its name states (`3.500% Notes due 2027`).
 */
function creditCoupon(row: CreditInstrument, data?: Pick<CreditDocumentsPayload, "instruments">): string {
  const coupon = instrumentFact(row, "coupon");
  const reading = couponReading(row);
  if (coupon) return reading && data ? `${reading.value.toFixed(couponDigits(data))}%` : factValue(coupon);
  return reading ? `${reading.value.toFixed(data ? couponDigits(data) : reading.digits)}%` : NO_VALUE;
}
/**
 * What a floating line pays over its base, in basis points (`S+148`,
 * `EURIBOR+175`), or the base alone when the filing names no margin. A
 * margin with no named base is read as SOFR for a dollar or undated currency
 * instrument, the market's base for dollar loans, and is left bare for any other.
 */
function creditMargin(row: CreditInstrument): string {
  const margin = instrumentFact(row, "margin"), reference = instrumentFact(row, "reference_rate");
  const named = reference ? words(typeof reference.value === "string" ? reference.value : creditValue(reference.value)) : null;
  if (margin) {
    const base = named ? baseLabel(named) : !row.currency || row.currency === "USD" ? "S" : "";
    const basisPoints = marginBasisPoints(margin);
    return basisPoints === null ? `${base}+${factValue(margin)}` : `${base}${basisPoints < 0 ? "-" : "+"}${Math.abs(basisPoints)}`;
  }
  return named ?? NO_VALUE;
}
const rankText = (row: CreditInstrument) => {
  const fact = instrumentFact(row, "ranking") ?? instrumentFact(row, "security");
  return fact ? sentence(creditValue(fact.value)) : NO_VALUE;
};
/** Ranking and security are free text; only a plain "secured" or "unsecured" classifies a line. */
function securityClass(row: CreditInstrument): "secured" | "unsecured" | null {
  const text = ["ranking", "security"].map((field) => { const fact = instrumentFact(row, field); return fact ? creditValue(fact.value).toLowerCase() : ""; }).join(" ");
  return /\bunsecured\b/.test(text) ? "unsecured" : /\bsecured\b/.test(text) ? "secured" : null;
}
const reasonKey = (text: string) => text.trim().replace(/\.$/, "").toLowerCase();
/**
 * The phrases the headroom check gives for a covenant it cannot compute, in plain
 * words. The payload carries the phrase and no code, so each is matched whole.
 * An empty line says nothing more than the missing figure, which comes first.
 */
const PLAIN_REASONS: Record<string, string | ((limit: string) => string)> = {
  "covenant boundary inclusivity is not established": (limit) => `The filing doesn't say if exactly ${limit} passes.`,
  "springing test; activation conditions require review": "Only tested once a trigger is met; the filing's trigger needs a read.",
  "covenant adjustments are not fully disclosed": "The filing does not spell out how the ratio is adjusted.",
  "no reported value for this covenant definition": "",
  "reported metric units or currency do not match the covenant": "The reported figure is in other units than the limit.",
  "reported metric definition or borrower scope does not match the covenant": "The reported figure is defined differently from the covenant's ratio.",
  "latest comparable financials are more than 190 days old": "The latest comparable financials are over 190 days old.",
  "financial period is in the future": "The comparable financials are dated in the future.",
  "financial period does not match the covenant test date": "The reported period is not the covenant's test date.",
  "a positive threshold is required to express percentage headroom": "Percentage headroom needs a limit above zero.",
};
/**
 * Why a covenant has no headroom, in a few plain words, or null when it has a
 * figure or no reason. The missing reported figure comes first when the
 * instrument's facts hold none for this covenant's metric; then what the
 * covenant's own terms or the check say. A step-up in the filing's adjustment
 * text is named with its limit. A phrase not known here is the payload's own,
 * as it came.
 */
export function covenantReason(row: Pick<CreditHeadroom, "id" | "status" | "reason" | "metric" | "threshold">, facts: readonly CreditFact[]): string | null {
  const raw = row.status === "compliant" || row.status === "breach" ? null : row.reason?.trim();
  if (!raw) return null;
  const fact = facts.find((entry) => entry.id === row.id);
  const limit = covenantNumber(row.threshold, fact);
  const known = PLAIN_REASONS[reasonKey(raw)];
  const reported = facts.some((entry) => entry.field === "reported_metric" && reasonKey(reportedMetricName(entry)) === reasonKey(row.metric));
  // Said only with the instrument's facts in hand: with none loaded, there is nothing to show it has no figure.
  const lead = known === "" || (facts.length > 0 && !reported) ? `No reported ${row.metric.trim()} to compare yet.` : null;
  const stepUp = /step[- ]?up to ([\d.]+)/i.exec(raw);
  let why: string | null;
  if (typeof known === "function") why = known(limit);
  else if (known !== undefined) why = known || null;
  else if (stepUp) why = `The ${limit} limit can step up to ${covenantNumber(Number(stepUp[1]), fact)}${/acquisition/i.test(raw) ? " after permitted acquisitions" : " under conditions in the filing"}.`;
  else why = `${sentence(raw)}${/[.!?]$/.test(raw) ? "" : "."}`;
  return [lead, why].filter(Boolean).join(" ");
}
/** The metric a reported-figure fact is for, from its structured value. */
function reportedMetricName(fact: CreditFact): string {
  return words(fields(fact.value)?.metric) ?? "";
}
/** What an issuer with no rows at all lacks: the issuer itself, or a debt instrument read from its filings. */
type CreditEmptyCause = "issuer" | "instruments";
/**
 * Why a payload has nothing to show in any section. Null when a section has a
 * row, or Pro holds some back: a preview that is partly locked is not empty.
 */
export function creditEmptyCause(data: Pick<CreditDocumentsPayload, "issuer" | "instruments" | "covenants" | "maturities" | "changeOfControl" | "lockedRows">): CreditEmptyCause | null {
  const rows = data.instruments.length + data.covenants.length + data.maturities.length + data.changeOfControl.length;
  return rows > 0 || data.lockedRows > 0 ? null : data.issuer ? "instruments" : "issuer";
}
/** The pane's line for an empty payload; the CLI says the same with the issuer's name. */
export const CREDIT_EMPTY_TITLE: Record<CreditEmptyCause, string> = {
  instruments: "No debt instrument has been read from this issuer's filings yet.",
  issuer: "This is not an issuer the credit documents cover.",
};
/** The maintenance covenant fact a headroom row was computed from, which says its unit. */
export const covenantFact = (data: Pick<CreditDocumentsPayload, "instruments">, row: Pick<CreditHeadroom, "id" | "instrumentId">): CreditFact | undefined =>
  data.instruments.find((item) => item.id === row.instrumentId)?.facts.find((item) => item.id === row.id);
/** What a screen row flags, in the words the pane and its exports use. */
export const screenSignal = (row: Pick<CreditScreenRow, "kind" | "value">) =>
  row.kind === "springing_maturity" ? "Springing maturity" : row.value != null && row.value < 0 ? "Breach" : "Low headroom";
export const screenRowId = (row: CreditScreenRow) => `${row.symbol}:${row.instrumentId}:${row.kind}:${row.date ?? ""}:${row.reason}`;
/** Wall currencies, the one with the most instruments first so the wall opens on the issuer's main debt. */
export function creditCurrencies(data: CreditDocumentsPayload): string[] {
  const count = (currency: string) => sum(data.maturities.filter((row) => row.currency === currency).map((row) => row.instruments.length));
  return [...new Set(data.maturities.map((row) => row.currency))].sort((a, b) => count(b) - count(a) || a.localeCompare(b));
}
/** A native-currency wall: never add USD, EUR and JPY amounts together. */
export function creditMaturityRows(data: CreditDocumentsPayload, currency: string): CreditMaturityBucket[] {
  return data.maturities.filter((row) => row.currency === currency).sort((a, b) => a.year - b.year);
}
export function maturitySeries(rows: readonly CreditMaturityBucket[], currency: string, color: string): ResolvedSeries[] {
  if (!rows.length) return [];
  const points = [scalarPoint(new Date(Date.UTC(rows[0]!.year-1, 6, 1)), null), ...rows.map((row) => scalarPoint(new Date(Date.UTC(row.year, 0, 1)), row.principal)), scalarPoint(new Date(Date.UTC(rows.at(-1)!.year, 6, 1)), null)];
  return [{ ...staticSeries(points, { id: "credit-principal", label: `Principal due (${currency})`, color, style: "columns", calendarSpaced: true }), unit: currency, unitGroup: currency }];
}

/** Below this headroom a covenant is close enough to its limit to flag. */
const LOW_HEADROOM = 20;
export const headroomTone = (row: Pick<CreditHeadroom, "headroomPercent" | "status">): "negative" | "warning" | undefined =>
  row.headroomPercent == null ? undefined : row.status === "breach" || row.headroomPercent < 0 ? "negative" : row.headroomPercent < LOW_HEADROOM ? "warning" : undefined;
/** How much of the limit the reported metric uses: 1 sits on the threshold, above 1 is past it. */
export function covenantUsage(row: Pick<CreditHeadroom, "headroomPercent" | "comparator">): number | null {
  if (row.headroomPercent == null) return null;
  const headroom = row.headroomPercent / 100;
  return row.comparator === "maximum" ? 1 - headroom : headroom <= -1 ? Number.POSITIVE_INFINITY : 1 / (1 + headroom);
}

const YEAR_MS = 365.25 * 86_400_000;
/**
 * The capital structure in figures, measured at the disclosure date. Amounts are
 * added only within one currency, and a figure the documents cannot support is
 * left out. A preview holds part of the structure, so it has no totals.
 */
export function capitalFigures(data: CreditDocumentsPayload): StatItem[] {
  if (data.access === "preview") return [];
  const live = data.instruments.filter((row) => !isClosed(row));
  const held = live.flatMap((row) => { const amount = instrumentOutstanding(row); return amount != null && row.currency ? [{ row, amount, currency: row.currency }] : []; });
  if (!held.length) return [];
  const count = (currency: string) => held.filter((entry) => entry.currency === currency).length;
  const currencies = [...new Set(held.map((entry) => entry.currency))].sort((a, b) => count(b) - count(a) || a.localeCompare(b));
  const primary = currencies[0]!, several = currencies.length > 1;
  const inCurrency = (currency: string) => held.filter((entry) => entry.currency === currency);
  const main = inCurrency(primary), mainTotal = sum(main.map((entry) => entry.amount));
  const unit = (currency = primary) => several ? ` ${currency}` : "";
  const items: StatItem[] = [{ id: "outstanding", label: "Outstanding", value: `${creditAmount(mainTotal)} ${primary}`,
    detail: currencies.slice(1).map((currency) => `+${creditAmount(sum(inCurrency(currency).map((entry) => entry.amount)))} ${currency}`).join(" ") || undefined }];
  const reference = data.asOf ?? new Date().toISOString().slice(0, 10);
  const next = held.filter((entry) => entry.row.maturity && entry.row.maturity >= reference).sort((a, b) => a.row.maturity!.localeCompare(b.row.maturity!))[0];
  if (next) {
    const due = sum(held.filter((entry) => entry.row.maturity === next.row.maturity && entry.currency === next.currency).map((entry) => entry.amount));
    items.push({ id: "next-maturity", label: "Next maturity", value: next.row.maturity!, detail: `${creditAmount(due)}${unit(next.currency)}` });
  }
  const computed = data.covenants.filter((row) => row.headroomPercent != null && live.some((item) => item.id === row.instrumentId));
  if (computed.length) {
    const tightest = computed.reduce((low, row) => row.headroomPercent! < low.headroomPercent! ? row : low);
    items.push({ id: "min-headroom", label: "Min headroom", value: creditPercent(tightest.headroomPercent), tone: headroomTone(tightest), detail: tightest.status === "breach" ? "breach" : undefined });
  }
  const lines = main.filter((entry) => entry.row.commitment != null && entry.row.drawn != null && entry.row.commitment >= entry.row.drawn);
  if (lines.length) {
    const commitment = sum(lines.map((entry) => entry.row.commitment!));
    items.push({ id: "undrawn", label: "Undrawn", value: `${creditAmount(commitment - sum(lines.map((entry) => entry.row.drawn!)))}${unit()}`, detail: `of ${creditAmount(commitment)}` });
  }
  const dated = main.filter((entry) => entry.row.maturity && entry.amount > 0);
  if (dated.length) {
    const from = Date.parse(reference), weight = sum(dated.map((entry) => entry.amount));
    const years = sum(dated.map((entry) => entry.amount * Math.max(0, Date.parse(entry.row.maturity!) - from) / YEAR_MS)) / weight;
    const final = dated.map((entry) => entry.row.maturity!).sort().at(-1)!;
    items.push({ id: "avg-maturity", label: "Avg maturity", value: `${years.toFixed(1)}y`, detail: `${several ? `${primary} · ` : ""}final ${final.slice(0, 4)}` });
  }
  const classes = main.map((entry) => securityClass(entry.row));
  if (mainTotal > 0 && classes.every(Boolean)) {
    const secured = sum(main.filter((_, index) => classes[index] === "secured").map((entry) => entry.amount));
    items.push({ id: "secured", label: "Secured", value: `${Math.round(100 * secured / mainTotal)}%`, detail: secured ? `${creditAmount(secured)}${unit()}` : undefined });
  }
  const covenanted = new Set(data.covenants.map((row) => row.instrumentId).filter((id) => live.some((row) => row.id === id)));
  if (covenanted.size) items.push({ id: "covenanted", label: "Covenanted", value: `${covenanted.size} of ${live.length}` });
  const puts = data.changeOfControl.filter((row) => row.currency === primary && row.principal != null);
  if (puts.length) {
    const rates = new Set(puts.map((row) => row.putPercent));
    items.push({ id: "control-put", label: "CoC put", value: `${creditAmount(sum(puts.map((row) => row.principal!)))}${unit()}`, detail: rates.size === 1 && puts[0]!.putPercent != null ? `at ${puts[0]!.putPercent}%` : undefined });
  }
  return items;
}

type Column<Id extends string> = DataTableColumn & { id: Id };
/** Narrow panes drop whole columns, least important first, instead of scrolling sideways; the scrollbar keeps its cell. */
function fitColumns<Id extends string>(columns: readonly Column<Id>[], width: number, dropOrder: readonly Id[]): Column<Id>[] {
  return dropColumnsToFit(columns, width - 1, dropOrder);
}

type CapitalColumnId = "name" | "facility" | "coupon" | "margin" | "maturity" | "principal" | "commitment" | "currency" | "ranking" | "control";
/**
 * Notes and loans each fill their own columns: a note's fixed coupon and its
 * principal, a line's margin over its base, what is drawn and the commitment.
 */
const CAPITAL_COLUMNS: Column<CapitalColumnId>[] = [
  { id: "name", label: "Instrument", width: 24, flexGrow: 1, align: "left" },
  { id: "facility", label: "Type", width: 12, align: "left" },
  { id: "coupon", label: "Coupon", width: 7, align: "right" },
  { id: "margin", label: "Margin", width: 16, align: "left" },
  { id: "maturity", label: "Maturity", width: 11, align: "left" },
  { id: "principal", label: "Outstanding", width: 11, align: "right" },
  { id: "commitment", label: "Commitment", width: 10, align: "right" },
  { id: "currency", label: "CCY", width: 3, align: "left" },
  { id: "ranking", label: "Rank", width: 26, align: "left" },
  { id: "control", label: "CoC put", width: 7, align: "right" },
];
/** Text columns take the width their values and their label need, up to the column's own width. */
const FITTED_CAPITAL = new Set<CapitalColumnId>(["facility", "coupon", "margin", "ranking"]);
const SPARSE_CAPITAL = new Set<CapitalColumnId>(["ranking", "control"]);
/**
 * The one currency every instrument with an amount is in, which the amount
 * columns' labels then carry instead of a CCY column; null for several, or an
 * amount whose currency the filing does not give.
 */
function capitalSharedCurrency(data: Pick<CreditDocumentsPayload, "instruments">): string | null {
  const priced = data.instruments.filter((row) => instrumentOutstanding(row) != null || row.commitment != null);
  const currencies = new Set(data.instruments.map((row) => row.currency).filter(Boolean));
  return priced.length > 0 && currencies.size === 1 && priced.every((row) => row.currency) ? [...currencies][0]! : null;
}
export function capitalColumns(data: CreditDocumentsPayload, width: number): DataTableColumn[] {
  const rows = data.instruments;
  const texts = (id: CapitalColumnId) => rows.map((row) => capitalCell(row, id, data));
  const disclosed = (id: CapitalColumnId) => texts(id).filter((text) => text !== NO_VALUE).length;
  const shared = capitalSharedCurrency(data);
  // A column nothing discloses is left out (ranking and puts need most
  // instruments), and so is a type every instrument has.
  const columns = CAPITAL_COLUMNS.filter((column) => column.id === "name"
    || (column.id === "facility" && rows.length > 1 && new Set(texts("facility")).size === 1 ? false
      : column.id === "currency" && shared ? false
        : SPARSE_CAPITAL.has(column.id) ? disclosed(column.id) * 2 > rows.length : disclosed(column.id) > 0))
    .map((column) => FITTED_CAPITAL.has(column.id) ? { ...column, width: Math.min(column.width, Math.max(4, displayWidth(column.label), ...rows.map((row) => displayWidth(capitalCell(row, column.id, data))))) } : column);
  const fit = (fitted: Column<CapitalColumnId>[]) => fitColumns(fitted, width, ["control", "ranking", "facility", "margin", "coupon", "maturity", "commitment"]);
  if (!shared) return fit(columns);
  // The amounts' labels carry the one currency while that costs no column.
  const labelled = fit(columns.map((column) => {
    if (column.id !== "principal" && column.id !== "commitment") return column;
    const label = `${column.label} ${shared}`;
    return { ...column, label, width: Math.max(column.width, displayWidth(label)) };
  }));
  const plain = fit(columns);
  return labelled.length >= plain.length ? labelled : plain;
}
/** "4.250% Notes due 2028 (NVIDIA Corporation)" without the name every row of the table ends in. */
function withoutSharedIssuer(name: string, rows: readonly Pick<CreditInstrument, "name">[]): string {
  const issuer = / \([^()]+\)$/.exec(name)?.[0];
  return issuer && rows.length > 1 && rows.every((row) => row.name.endsWith(issuer)) ? name.slice(0, -issuer.length) : name;
}
export function capitalCell(row: CreditInstrument, column: string, data: CreditDocumentsPayload): string {
  const control = data.changeOfControl.find((entry) => entry.instrumentId === row.id);
  switch (column) {
    case "name": {
      const name = withoutSharedIssuer(row.name, data.instruments);
      return isClosed(row) ? `${name} (${row.lifecycle})` : name;
    }
    case "principal": return creditFigure(instrumentOutstanding(row));
    case "commitment": return creditFigure(row.commitment);
    case "currency": return row.currency ?? NO_VALUE;
    case "maturity": return row.maturity ?? NO_VALUE;
    case "coupon": return creditCoupon(row, data);
    case "margin": return creditMargin(row);
    case "facility": return row.facilityType ? fieldLabel(row.facilityType) : NO_VALUE;
    case "ranking": return rankText(row);
    case "control": return control ? (control.putPercent === null ? "Trigger" : `${control.putPercent}%`) : NO_VALUE;
    default: return "";
  }
}

type CovenantColumnId = "metric" | "threshold" | "current" | "headroom" | "usage" | "status" | "date" | "instrument";
const COVENANT_COLUMNS: Column<CovenantColumnId>[] = [
  { id: "metric", label: "Covenant", width: 20, flexGrow: 1, align: "left" },
  { id: "threshold", label: "Limit", width: 7, align: "right" },
  { id: "current", label: "Reported", width: 8, align: "right" },
  { id: "headroom", label: "Headroom", width: 8, align: "right" },
  { id: "usage", label: "Usage", width: 12, align: "left" },
  { id: "status", label: "Status", width: 12, align: "left" },
  { id: "date", label: "As of", width: 11, align: "left" },
  { id: "instrument", label: "Instrument", width: 22, align: "left" },
];
export const covenantColumns = (width: number): DataTableColumn[] => fitColumns(COVENANT_COLUMNS, width, ["instrument", "usage", "date", "current"]);

type MaturityColumnId = "year" | "principal" | "share" | "cumulative" | "instruments";
const MATURITY_COLUMNS: Column<MaturityColumnId>[] = [
  { id: "year", label: "Year", width: 6, align: "left" },
  { id: "principal", label: "Principal", width: 9, align: "right" },
  { id: "share", label: "Share", width: 6, align: "right" },
  { id: "cumulative", label: "Cumulative", width: 10, align: "right" },
  { id: "instruments", label: "Instrument", width: 24, flexGrow: 1, align: "left" },
];
/** A preview wall is partial, so shares of it would mislead. */
export const maturityColumns = (width: number, preview: boolean): DataTableColumn[] =>
  fitColumns(preview ? MATURITY_COLUMNS.filter((column) => column.id !== "share" && column.id !== "cumulative") : MATURITY_COLUMNS, width, ["cumulative", "share"]);
/** Each instrument's share of the currency's wall, and the running share in maturity order. */
export function maturityShares(rows: readonly CreditMaturityBucket[]): Map<string, { share: number; cumulative: number }> {
  const total = sum(rows.map((row) => row.principal));
  const shares = new Map<string, { share: number; cumulative: number }>();
  let running = 0;
  for (const row of rows) for (const instrument of row.instruments) {
    running += instrument.principal;
    if (total > 0) shares.set(`${row.year}:${instrument.id}`, { share: 100 * instrument.principal / total, cumulative: 100 * running / total });
  }
  return shares;
}

type ScreenColumnId = "symbol" | "kind" | "value" | "date" | "instrument" | "reason";
const SCREEN_COLUMNS: Column<ScreenColumnId>[] = [
  { id: "symbol", label: "Issuer", width: 8, align: "left" },
  { id: "kind", label: "Signal", width: 18, align: "left" },
  { id: "value", label: "Headroom", width: 8, align: "right" },
  { id: "date", label: "Date", width: 11, align: "left" },
  { id: "instrument", label: "Instrument", width: 26, align: "left" },
  { id: "reason", label: "Condition", width: 36, align: "left" },
];
/** The condition takes the spare width; without it, the instrument does. */
export const screenColumns = (width: number): DataTableColumn[] => {
  const columns = fitColumns(SCREEN_COLUMNS, width, ["reason", "date"]);
  const grow = columns.some((column) => column.id === "reason") ? "reason" : "instrument";
  return columns.map((column) => column.id === grow ? { ...column, flexGrow: 1 } : column);
};

type FactColumnId = "field" | "value" | "asOf" | "filed" | "status";
const FACT_COLUMNS: Column<FactColumnId>[] = [
  { id: "field", label: "Term", width: 22, align: "left" },
  { id: "value", label: "Disclosed value", width: 30, flexGrow: 1, align: "left" },
  { id: "asOf", label: "As of", width: 11, align: "left" },
  { id: "filed", label: "Filed", width: 11, align: "left" },
  { id: "status", label: "Revision", width: 10, align: "left" },
];
/** Current terms are all in effect, so only history needs the revision column. */
export const factColumns = (view: string, width: number): DataTableColumn[] => view === "history"
  ? fitColumns(FACT_COLUMNS, width, ["asOf"])
  : fitColumns(FACT_COLUMNS.filter((column) => column.id !== "status"), width, ["filed"]);
/** History that only repeats the current terms has no amendment to show. */
export const hasAmendments = (row: CreditInstrument) => (row.history ?? []).some((fact) => fact.status !== "active" || !row.facts.some((current) => current.id === fact.id));

export function maturityAxis(rows: readonly CreditMaturityBucket[]) {
  const start=Date.UTC((rows[0]?.year ?? 2000)-1,6,1), end=Date.UTC(rows.at(-1)?.year ?? 2000,6,1);
  return { ticks: rows.map((row) => ({label:String(row.year),ratio:(Date.UTC(row.year,0,1)-start)/(end-start)})), formatCursor:(ratio:number) => String(new Date(start+ratio*(end-start)).getUTCFullYear()) };
}

/** The source fact, not the magnitude, determines a covenant's unit. */
export function covenantNumber(value: number | null, fact: Pick<CreditFact, "currency" | "unit"> | undefined): string {
  if (value === null) return NO_VALUE;
  if (fact?.currency) return `${creditAmount(value)} ${fact.currency}`;
  if (fact?.unit === "ratio" || fact?.unit === "times") return `${value}x`;
  if (fact?.unit === "percent" || fact?.unit === "%") return `${value}%`;
  return `${value}${fact?.unit ? ` ${fact.unit}` : ""}`;
}
