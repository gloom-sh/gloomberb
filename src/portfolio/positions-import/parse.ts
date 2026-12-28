/**
 * Reads a broker's positions export (the CSV a brokerage's positions or holdings page downloads, or
 * the first sheet of an Excel one) into the positions it lists: shares, cost and, where the file has one, the purchase date.
 */
import { resolveCurrencyUnit } from "../../utils/currency-units";
import { BROKER_LAYOUTS } from "./brokers";
import {
  conflictingIbkrScopePair,
  dedupeIbkrScopeEvidence,
  IBKR_SCOPE_CONFLICT,
  IbkrScopeIndex,
  IbkrScopeWorkBudget,
  IbkrScopeWorkLimitError,
  ibkrScopeKey,
  ibkrScopeKeyWithoutSection,
  type IbkrScopeEvidence,
} from "./ibkr-scope";
import { conflictingIbkrVenues, ibkrVenue, ibkrVenueIdentity, specificIbkrVenue } from "./listing";
import { readPositionsWorkbook } from "./xlsx";
import { errorMessage } from "../../utils/errors";
import { readHeader, type Header, type PositionsLayoutId, type Role } from "./columns";
import {
  readRow,
  SKIP_REASONS,
  skippedFileRow,
  TRADE_SIDE,
  type FilePosition,
  type PositionAmounts,
  type ReadRow,
  type RowOptions,
  type Section,
  type SkipKind,
  type SkippedFileRow,
} from "./rows";
import {
  filterIbkrDetailRows,
  hasCrossSectionIbkrScopeConflict,
  ibkrRowVenueConstraints,
  ibkrVenueSignature,
  ibkrZeroLookupKey,
  MAX_IBKR_SCOPE_ROWS,
  MAX_IBKR_ZERO_SUMMARY_LOOKUPS,
  reconcileIbkrSection,
  rowToIbkrScopeEvidence,
  skippedGroupsByPositions,
  zeroSummariesByPositions,
  type IbkrLotVenues,
  type IbkrReadRow,
  type IbkrSkippedGroup,
  type IbkrZeroSummary,
} from "./ibkr-rows";
import {
  DECIMAL_COMMA_ONLY,
  DECIMAL_POINT_ONLY,
  fold,
  MAX_NUMBER_CELL,
  numberBody,
  PositionsFileError,
  readCurrency,
  readRecords,
  SLASHED_DATE,
  tidy,
  type CsvRecord,
} from "./cells";

/** The broker exports recognised by their columns, in the order the help names them. */
export const POSITIONS_EXPORT_BROKERS = [
  "Fidelity", "Schwab", "Vanguard", "E*TRADE", "Merrill", "DEGIRO", "BoursoBank", "comdirect", "Consorsbank", "ING",
  ...BROKER_LAYOUTS.map(({ name }) => name),
] as const;

export interface PositionsFile {
  layout: PositionsLayoutId;
  positions: FilePosition[];
  skipped: SkippedFileRow[];
  /** Zero-share IBKR summaries kept only for post-lookup overlap checks (never imported as positions). */
  ibkrZeroSummaries?: IbkrZeroSummary[];
  /** Skipped nonzero IBKR merge groups (e.g. netted to zero) kept only for post-lookup overlap checks. */
  ibkrSkippedGroups?: IbkrSkippedGroup[];
}

/** The largest export read: a brokerage's positions file is kilobytes, so anything bigger is the wrong file. */
export const MAX_POSITIONS_FILE_BYTES = 5 * 1024 * 1024;

/** The most positions one import takes: every symbol is looked up, and the preview lists each. */
export const MAX_IMPORT_POSITIONS = 1000;

/** The broker exports' default currency: their positions are in US dollars. */
const US_LAYOUTS: ReadonlySet<PositionsLayoutId> = new Set(["fidelity", "schwab", "vanguard", "etrade", "merrill"]);

/** A US brokerage's export, whose accounts hold US listings in US dollars. */
export function isUsBrokerLayout(layout: PositionsLayoutId): boolean {
  return US_LAYOUTS.has(layout);
}

function layoutOf(header: Header, schwabTitle: boolean): PositionsLayoutId {
  const has = (name: string) => header.names.has(name);
  if (header.layout) return header.layout;
  if (has("account number") && has("last price") && has("current value")) return "fidelity";
  if (has("investment name") && has("share price") && has("total value")) return "vanguard";
  if (has("price paid") && has("last price")) return "etrade";
  if (has("cob date") || (has("security description") && has("cusip") && has("account registration"))) return "merrill";
  if (schwabTitle || (has("security type") && (has("mkt val") || has("market value")) && has("cost basis"))) return "schwab";
  return "generic";
}

/**
 * The broker whose transaction export a header is, when that broker offers
 * no positions export to import instead: its activity is refused saying so.
 */
function transactionExportBroker(names: ReadonlySet<string>): string | null {
  const has = (name: string) => names.has(name);
  if (has("transaction id") && has("category") && has("asset class")) return "Trade Republic";
  if (has("reference") && has("asset type") && has("isin") && has("shares")) return "Scalable Capital";
  if (has("ticker") && has("price per share") && has("total amount")) return "Revolut";
  return null;
}

/** DEGIRO's account statement or transactions export, whose Portfolio export is the one to import. */
function degiroActivity(names: ReadonlySet<string>): boolean {
  const has = (name: string) => names.has(name);
  return (has("order id") || has("orderid")) && (has("isin") && (has("fx") || has("venue") || has("uitvoeringsplaats") || has("beurs") || has("reference exchange")));
}

/** Text two rows can be compared by: Xetra and XETRA, GBX and GBP are one. */
function listingPart(text: string | null, currency = false): string | null {
  if (!text) return null;
  return currency ? resolveCurrencyUnit(text).currency.toUpperCase() : fold(text).replace(/\s+/g, " ").trim();
}

/**
 * Whether two rows of one ISIN or symbol can be one position: their ticker,
 * venue and listing currency agree where both name one. IWDA on Amsterdam and
 * EUNL on Xetra are one fund on two listings, held twice.
 */
function sameListing(left: ReadRow, right: ReadRow): boolean {
  const agree = (a: string | null, b: string | null) => a === null || b === null || a === b;
  if (left.ibkr && right.ibkr
    && conflictingIbkrVenues([
      ...ibkrRowVenueConstraints(left as IbkrReadRow),
      ...ibkrRowVenueConstraints(right as IbkrReadRow),
    ])) {
    return false;
  }
  return agree(left.ticker, right.ticker)
    && agree(listingPart(left.exchange), listingPart(right.exchange))
    && agree(listingPart(left.listingCurrency, true), listingPart(right.listingCurrency, true));
}

/**
 * Assign the first compatible set in file order before splitting for lookup.
 * A blank can match either of two incompatible rows. Check all representatives
 * of a set and keep repeated declarations where they first appeared.
 */
function groupForLookup(entries: ReadRow[], remaining: number) {
  const sets: ReadRow[][] = [];
  const byRepKey = new Map<string, number>();
  const groups = new Map<string, ReadRow[]>();
  for (const entry of entries) {
    const repKey = JSON.stringify([
      entry.ticker,
      listingPart(entry.exchange),
      listingPart(entry.listingCurrency, true),
      entry.ibkr ? ibkrVenueSignature(ibkrRowVenueConstraints(entry as IbkrReadRow)) : null,
    ]);
    const known = byRepKey.get(repKey);
    if (known !== undefined) entry.setId = known;
    else {
      const set = sets.find((reps) => reps.every((rep) => sameListing(rep, entry)));
      if (set) {
        entry.setId = set[0]!.setId;
        set.push(entry);
      } else {
        if (sets.length >= remaining) {
          throw new PositionsFileError(`The file lists more than ${MAX_IMPORT_POSITIONS.toLocaleString("en-US")} positions, and an import takes at most ${MAX_IMPORT_POSITIONS.toLocaleString("en-US")}. Import each account's export on its own.`, "too-many");
        }
        sets.push([entry]);
      }
      byRepKey.set(repKey, entry.setId);
    }
    // A shared account currency and an explicit quote currency still need
    // separate lookups even when the file uses the same unit.
    const lookup = JSON.stringify([repKey, entry.listingCurrency && entry.sharedCurrency]);
    const group = groups.get(lookup);
    if (group) group.push(entry);
    else groups.set(lookup, [entry]);
  }
  return { setCount: sets.length, groups: [...groups.values()] };
}

/**
 * What tells one position apart from another of its ISIN or symbol: its
 * ticker, venue and listing currency as the file writes them, upper case and
 * without spaces (SWDA/LSE/GBP, EURONEXT-AMSTERDAM), so a shell can pass it.
 */
function listingTag(position: FilePosition): string {
  return [position.ticker, position.exchange, position.listingCurrency]
    .map((part) => fold(part ?? "").toUpperCase().replace(/[^A-Z0-9.]+/g, "-").replace(/^-+|-+$/g, ""))
    .filter(Boolean)
    .join("/");
}

// Use the original decimal cells only to detect cancellation. The cell
// length limit bounds the scale, even for the smallest accepted fraction.
function cancels(rows: readonly PositionAmounts[]): boolean {
  if (!rows.some((row) => row.shares < 0) || !rows.some((row) => row.shares > 0)) return false;
  let total = 0n;
  for (const { shareText } of rows) {
    const [whole, fraction = ""] = shareText.split(".");
    total += BigInt(whole + fraction.padEnd(MAX_NUMBER_CELL, "0"));
  }
  return total === 0n;
}

function setShares(rows: readonly PositionAmounts[]): number {
  return cancels(rows) ? 0 : tidy(rows.reduce((sum, row) => sum + row.shares, 0));
}

// Round once per compatible set, then again when independent identifiers
// resolve to one listing. Lookup subdivisions must never introduce rounding.
function sumShares(rows: readonly PositionAmounts[], setOrder: ReadonlyMap<number, number>): number {
  if (rows.every((row) => row.setId === rows[0]!.setId)) return setShares(rows);
  if (cancels(rows)) return 0;
  // Group the line-sorted rows before ordering the sets. Floating-point
  // addition depends on both the order within a set and the order of sets.
  const sets = Map.groupBy(rows, (row) => row.setId);
  let total = 0;
  for (const id of [...sets.keys()].sort((a, b) => setOrder.get(a)! - setOrder.get(b)!)) {
    total += setShares(sets.get(id)!);
  }
  return tidy(total);
}

/** Sum original rows in file order so lookup groups never change rounding or absolute cost weights. */
export function positionTotals(rows: readonly PositionAmounts[], setOrder?: ReadonlyMap<number, number>) {
  const first = rows[0]!;
  const shares = setOrder ? sumShares(rows, setOrder) : setShares(rows);
  const held = rows.reduce((sum, row) => sum + Math.abs(row.shares), 0);
  const costed = rows.every((row) => row.avgCost !== null);
  const avgCost = rows.length === 1 ? first.avgCost
    : costed ? tidy(rows.reduce((sum, row) => sum + row.avgCost! * Math.abs(row.shares), 0) / held) : null;
  const dates = rows.map((row) => row.dateAcquired).filter((date): date is string => !!date).sort();
  return { shares, avgCost, currency: first.currency, dateAcquired: dates[0] ?? null, lines: rows.map((row) => row.line) };
}

/** Several accounts or lots with the same listing constraints share a lookup. */
function mergeRows(rows: readonly ReadRow[], openGroups: readonly ReadRow[]): { position: FilePosition } | { skipped: SkippedFileRow[] } {
  const first = rows[0]!;
  const cusip = rows.find((row) => row.cusip)?.cusip;
  const skipAll = (kind: SkipKind, reason: string) =>
    rows.map((row) => skippedFileRow(row, row.line, row.symbol, kind, reason));
  const currencies = new Set(rows.map((row) => row.currency ?? ""));
  const conflict = currencies.size > 1
    ? skipAll("currencies", `${SKIP_REASONS.currencies} (${[...currencies].map((code) => code || "none").join(", ")})`)
    : undefined;
  const totals = positionTotals(rows);
  // Offsetting rows still contribute cost if another group resolves to the same listing.
  // Leave standalone closed positions skipped, without requiring a lookup.
  if (!conflict && totals.shares === 0 && !openGroups.some((other) =>
    (!first.isin || !other.isin || first.isin === other.isin)
    && (!first.ticker || !other.ticker || first.ticker === other.ticker))) {
    return { skipped: skipAll("netZero", SKIP_REASONS.netZero) };
  }
  return {
    position: {
      setId: first.setId,
      symbol: first.symbol,
      lookupSymbol: first.lookupSymbol,
      ticker: first.ticker,
      isin: first.isin,
      wkn: rows.find((row) => row.wkn)?.wkn ?? null,
      ...(cusip ? { cusip } : {}),
      exchange: first.exchange,
      listingCurrency: first.listingCurrency,
      sharedCurrency: rows.every((row) => !row.listingCurrency || row.sharedCurrency),
      description: rows.find((row) => row.description)?.description ?? null,
      ...totals,
      ...(conflict ? { conflict, currency: null, avgCost: null } : {}),
      sourceRows: rows.map(({ setId, line, cusip, shareText, shares, avgCost, currency, dateAcquired }) =>
        ({ setId, line, ...(cusip ? { cusip } : {}), shareText, shares, avgCost, currency, dateAcquired })),
    },
  };
}

function readSections(records: readonly CsvRecord[]): { sections: Section[]; schwabTitle: boolean } {
  const sections: Section[] = [];
  const ibkrStatement = records.some(({ cells }) => /^(?:open positions|statement)$/i.test(cells[0] ?? "") && /^header$/i.test(cells[1] ?? ""));
  let schwabTitle = false;
  let current: Section | null = null;
  let title: string | null = null;
  let beaHoldings = false;
  for (const record of records) {
    const [tag, marker] = record.cells;
    if (ibkrStatement && !/^(?:open positions|trades)$/i.test(tag ?? "")) {
      current = null;
      continue;
    }
    if (/^positions for\b/i.test(record.cells[0] ?? "")) schwabTitle = true;
    if (ibkrStatement && !/^(?:header|data)$/i.test(marker ?? "")) continue;
    const header = readHeader(record.cells);
    if (header) {
      current = { header, records: [], title };
      beaHoldings ||= header.layout === "bea";
      sections.push(current);
      continue;
    }
    const heading = record.cells.filter(Boolean);
    if (beaHoldings && heading.length === 1 && /^(?:pending settlement|linked deposit summary\b|important notice\b|notes?:?$)/i.test(heading[0]!)) break;
    if (heading.length === 1 && /^(?:stocks?|shares|etfs?|bonds?(?: and notes?)?|unit trusts?|structured products?|other securities|(?:(?:stock|index|listed|equity|contract) )*options?|contracts for difference|futures)$/i.test(heading[0]!)) {
      title = heading[0]!;
      if (current?.header.layout === "saxo" || current?.header.layout === "bea") {
        current = { header: current.header, records: [], title };
        sections.push(current);
      } else current?.records.push(record);
      continue;
    }
    current?.records.push(record);
  }
  return { sections, schwabTitle };
}

function pickDelimiter(text: string): { delimiter: string; records: CsvRecord[] } {
  let fallback: { delimiter: string; records: CsvRecord[] } | null = null;
  for (const delimiter of [",", "\t", ";"]) {
    const records = readRecords(text, delimiter);
    fallback ??= { delimiter, records };
    if (records.some((record) => readHeader(record.cells))) return { delimiter, records };
  }
  return fallback!;
}

const NUMBER_ROLES: readonly Role[] = ["quantity", "costTotal", "costPerShare", "value", "gain", "price"];

interface DecimalMarks {
  /** The file's way, for a column whose numbers do not say: also how its dates are read. */
  file: boolean;
  /** A column's own way, where its numbers say it: comdirect writes 2.5 shares at 98,51. */
  columns: Map<Section, Map<number, boolean>>;
}

/**
 * Whether the file's numbers are written with a decimal comma (1.234,56),
 * column by column. Only a number no decimal point could mean says so: 1,500
 * is read as fifteen hundred, as a US export means it, unless its column (or,
 * for a column that does not say, the file) also writes 12,5 or 1.234,56 and
 * never 12.50. A file in another language than English writes a decimal
 * comma unless its numbers say otherwise; a comma-separated English file
 * never does unless they say so.
 */
function readDecimalMarks(sections: readonly Section[]): DecimalMarks {
  const columns = new Map<Section, Map<number, boolean>>();
  let comma = false;
  let point = false;
  for (const section of sections) {
    const marks = new Map<number, boolean>();
    for (const index of new Set(NUMBER_ROLES.flatMap((role) => section.header.columns[role] ?? []))) {
      let columnComma = false;
      let columnPoint = false;
      for (const record of section.records) {
        const body = numberBody(record.cells[index] ?? "");
        if (!body) continue;
        if (DECIMAL_POINT_ONLY.test(body)) columnPoint = true;
        else if (DECIMAL_COMMA_ONLY.test(body)) columnComma = true;
      }
      if (columnComma !== columnPoint) marks.set(index, columnComma);
      comma ||= columnComma && !columnPoint;
      point ||= columnPoint && !columnComma;
    }
    columns.set(section, marks);
  }
  const local = sections.some((section) => section.header.local);
  return { file: comma && !point ? true : point && !comma ? false : local, columns };
}

/**
 * Whether the file's slashed dates put the day first. A part over 12 says
 * which; a file whose dates never do follows its numbers (a decimal comma
 * writes the day first) and its currencies (a table in none of them USD).
 */
function writesDayFirst(sections: readonly Section[], decimalComma: boolean, layout: PositionsLayoutId): boolean {
  let dayFirst = false;
  let monthFirst = false;
  let usd = false;
  let otherCurrency = false;
  for (const section of sections) {
    const { date } = section.header.columns;
    const currency = section.header.costCurrencyColumn;
    for (const record of section.records) {
      const slashed = date === undefined ? null : SLASHED_DATE.exec((record.cells[date] ?? "").trim().split(/\s/)[0] ?? "");
      if (slashed) {
        if (Number(slashed[1]) > 12) dayFirst = true;
        if (Number(slashed[2]) > 12) monthFirst = true;
      }
      const code = section.header.costCurrency ?? (currency === null ? null : readCurrency(record.cells[currency] ?? ""));
      if (code === "USD") usd = true;
      else if (code) otherCurrency = true;
    }
  }
  if (dayFirst !== monthFirst) return dayFirst;
  return decimalComma || (layout === "generic" && otherCurrency && !usd) || (layout !== "generic" && !US_LAYOUTS.has(layout));
}

/** A table whose Type column holds buys and sells is a trade history, whatever its other columns. */
function listsTrades(section: Section): boolean {
  const index = section.header.typeColumn;
  if (index === null) return false;
  const values = section.records.map((record) => fold((record.cells[index] ?? "").trim())).filter(Boolean);
  return values.length > 0 && values.filter((value) => TRADE_SIDE.test(value)).length * 2 >= values.length;
}

/** Why a file of only activity is refused, naming what to import instead where the broker has one. */
function activityError(sections: readonly Section[]): PositionsFileError {
  const names = new Set(sections.flatMap((section) => [...section.header.names]));
  if (names.has("activity date") && names.has("trans code") && names.has("instrument")) {
    return new PositionsFileError("This Robinhood export lists activity, not holdings. Import a holdings table with Symbol and Quantity columns.", "activity");
  }
  const broker = transactionExportBroker(names);
  if (broker) {
    return new PositionsFileError(`This is ${broker}'s transaction export, which lists trades rather than holdings, and ${broker} offers no positions export to import instead. Import a table of your holdings with an ISIN (or Symbol) column and a Quantity column.`, "activity");
  }
  if (degiroActivity(names)) {
    return new PositionsFileError("This is DEGIRO's transactions or account statement, not its positions. In DEGIRO, export Portfolio instead.", "activity");
  }
  return new PositionsFileError("This is an activity history (trades and transfers), not a positions export. Download the positions or holdings page instead.", "activity");
}

/**
 * A file's bytes as text: UTF-16 by its byte order mark (Excel's Unicode
 * text) or its zero bytes, UTF-8, else Windows-1252 (Excel's CSV on Windows).
 */
export function decodePositionsFile(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  if (bytes.length >= 4 && bytes[0] !== 0 && bytes[1] === 0 && bytes[2] !== 0 && bytes[3] === 0) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] !== 0 && bytes[2] === 0 && bytes[3] !== 0) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Whether a file's bytes are a zip archive: an Excel workbook (.xlsx), not a CSV. */
function isZip(bytes: Uint8Array): boolean {
  return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/**
 * The positions of a file as it was saved: an Excel workbook's first sheet,
 * or CSV text in any of the encodings `decodePositionsFile` reads.
 */
export function parsePositionsBytes(bytes: Uint8Array, now = new Date()): PositionsFile {
  if (isZip(bytes)) {
    let rows: string[][];
    try {
      rows = readPositionsWorkbook(bytes, (row) => readHeader(row)?.layout === "saxo");
    } catch (error) {
      throw new PositionsFileError(`Could not read the workbook: ${errorMessage(error)}. Save it as CSV and import that.`, "no-table");
    }
    return parsePositionsRecords(rows.map((cells, index) => ({ line: index + 1, cells: cells.map((cell) => cell.trim()) })), now);
  }
  return parsePositionsFile(decodePositionsFile(bytes), now);
}

/**
 * The positions a broker's export lists, and the rows it names that are not
 * imported with the reason. Throws `PositionsFileError` when the file has no
 * positions table: no header row with a symbol, an ISIN (or a fund name) and
 * a share count, or only an activity history.
 */
export function parsePositionsFile(text: string, now = new Date()): PositionsFile {
  const { records } = pickDelimiter(text.replace(/^\uFEFF/, ""));
  return parsePositionsRecords(records, now);
}

function parsePositionsRecords(records: readonly CsvRecord[], now: Date): PositionsFile {
  const { sections, schwabTitle } = readSections(records);
  const lotVenues = new Map<number, IbkrLotVenues>();
  const coveredLotEvidence = new Map<number, IbkrScopeEvidence[]>();
  const rollupCounter = { next: 1 };
  const scopeBudget = new IbkrScopeWorkBudget();
  const holdings = sections.filter((section) => !section.header.activity && !listsTrades(section))
    .map(filterIbkrDetailRows);
  if (holdings.length === 0) {
    throw sections.length > 0
      ? activityError(sections)
      : new PositionsFileError("No positions table found: the file needs a header row with a Symbol (or Ticker, or ISIN) column and a Quantity (or Shares) column.", "no-table");
  }
  const layout = layoutOf(holdings[0]!.header, schwabTitle);
  const marks = readDecimalMarks(holdings);
  const dayFirst = writesDayFirst(holdings, marks.file, layout);
  const skipped: SkippedFileRow[] = [];
  const positionsRead: ReadRow[] = [];
  const survivingIbkr: IbkrReadRow[] = [];
  const zeroIbkrSummaries: IbkrReadRow[] = [];
  let rawIbkrScopeRows = 0;
  let scopeConflict = false;
  try {
    for (const [sectionIndex, section] of holdings.entries()) {
      const columns = marks.columns.get(section);
      const options: RowOptions = {
        decimalComma: (index) => (index === undefined ? undefined : columns?.get(index)) ?? marks.file,
        dayFirst,
        defaultCurrency: US_LAYOUTS.has(section.header.layout ?? layout) ? "USD" : null,
        sectionTitle: section.title,
        sectionIndex,
        now,
      };
      const sectionRows: ReadRow[] = [];
      const sectionZeroSummaries: IbkrReadRow[] = [];
      for (const record of section.records) {
        const reading = readRow(record, section.header, options);
        if (reading.kind === "skipped") {
          skipped.push(reading.skipped);
          if (reading.ibkrZeroSummary) {
            rawIbkrScopeRows += 1;
            if (rawIbkrScopeRows > MAX_IBKR_SCOPE_ROWS) {
              throw new PositionsFileError(
                `The IBKR file has more than ${MAX_IBKR_SCOPE_ROWS.toLocaleString("en-US")} position rows to validate. Export summary rows only, filter out closed zero positions, or split the file by account.`,
                "too-many",
              );
            }
            sectionZeroSummaries.push(reading.ibkrZeroSummary);
          }
        }
        if (reading.kind === "position") {
          if (reading.row.ibkr) {
            rawIbkrScopeRows += 1;
            if (rawIbkrScopeRows > MAX_IBKR_SCOPE_ROWS) {
              throw new PositionsFileError(
                `The IBKR file has more than ${MAX_IBKR_SCOPE_ROWS.toLocaleString("en-US")} position rows to validate. Export summary rows only, filter out closed zero positions, or split the file by account.`,
                "too-many",
              );
            }
          }
          sectionRows.push(reading.row);
        }
      }
      if (section.header.layout === "ibkr") {
        const ibkrRows = sectionRows as IbkrReadRow[];
        const reconciled = reconcileIbkrSection(
          [...ibkrRows, ...sectionZeroSummaries],
          lotVenues,
          coveredLotEvidence,
          rollupCounter,
          scopeBudget,
        );
        scopeConflict ||= reconciled.scopeConflict;
        for (const row of ibkrRows) {
          if (reconciled.suppressedLines.has(row.line)) continue;
          positionsRead.push(row);
          survivingIbkr.push(row);
        }
        zeroIbkrSummaries.push(...sectionZeroSummaries);
      } else {
        positionsRead.push(...sectionRows);
      }
    }
    const crossSectionRows = [...survivingIbkr, ...zeroIbkrSummaries];
    if (scopeConflict || (crossSectionRows.length > 1 && hasCrossSectionIbkrScopeConflict(crossSectionRows, lotVenues, coveredLotEvidence, scopeBudget))) {
      throw new PositionsFileError(IBKR_SCOPE_CONFLICT, "scope");
    }
    const bySymbol = new Map<string, ReadRow[][]>();
    const splitVenue = (row: ReadRow) => lotVenues.get(row.line)?.splitVenue ?? row.exchange;
    let totalSets = 0;
    for (const [key, entries] of Map.groupBy(positionsRead, (row) => row.lookupSymbol)) {
      // Only use a concrete lot venue for lookup when it keeps conflicting listings apart.
      if (entries.length > 1 && entries.some((row) => lotVenues.get(row.line)?.splitVenue)
        && conflictingIbkrVenues(entries.map(splitVenue))) {
        for (const row of entries) row.exchange = splitVenue(row);
      }
      const { groups, setCount } = groupForLookup(entries, MAX_IMPORT_POSITIONS - totalSets);
      totalSets += setCount;
      bySymbol.set(key, groups);
    }
    // Each group has uniform identifiers. Only its first row is needed to check for possible matches.
    const openGroups = [...bySymbol.values()].flat()
      .filter((rows) => setShares(rows) !== 0)
      .map((rows) => rows[0]!);
    const positions: FilePosition[] = [];
    const ibkrSkippedGroups: IbkrSkippedGroup[] = [];
    for (const [key, groups] of bySymbol) {
      const tags = new Set<string>();
      for (const rows of groups) {
        const rawEvidence: IbkrScopeEvidence[] = [];
        for (const row of rows) {
          if (!row.ibkr) continue;
          const ibkrRow = row as IbkrReadRow;
          rawEvidence.push(rowToIbkrScopeEvidence(ibkrRow, ibkrRow.ibkr.scope, lotVenues.get(row.line)?.constraints));
          for (const lotEv of coveredLotEvidence.get(row.line) ?? []) rawEvidence.push(lotEv);
        }
        const ibkrEvidence = dedupeIbkrScopeEvidence(rawEvidence);
        if (ibkrEvidence.length > 1) {
          const index = new IbkrScopeIndex<number>();
          const specs = ibkrEvidence.map((ev) => ({
            scope: ev.scope,
            isZero: false,
            conid: ev.conid,
            specificVenue: specificIbkrVenue(ev.venues),
          }));
          for (let i = 0; i < ibkrEvidence.length; i += 1) index.add(specs[i]!, i);
          for (let i = 0; i < ibkrEvidence.length; i += 1) {
            const a = ibkrEvidence[i]!;
            const conflict = index.someCandidate(specs[i]!, scopeBudget, (j) => {
              if (j <= i) return false;
              const b = ibkrEvidence[j]!;
              if (a.conid && b.conid && a.conid !== b.conid) return false;
              if (a.isin && b.isin && a.isin !== b.isin) return false;
              if (a.currency && b.currency && a.currency !== b.currency) return false;
              if (conflictingIbkrVenues([...a.venues, ...b.venues])) return false;
              return conflictingIbkrScopePair(a.scope, b.scope);
            });
            if (conflict) throw new PositionsFileError(IBKR_SCOPE_CONFLICT, "scope");
          }
        }
        const rowVenues = [...new Set(rows.flatMap((row) =>
          row.ibkr ? ibkrRowVenueConstraints(row as IbkrReadRow).map(ibkrVenueIdentity) : []))];
        const merged = mergeRows(rows, openGroups);
        if (!("position" in merged)) {
          skipped.push(...merged.skipped);
          // Preserve per-scope validation evidence (including covered lots and missing fields)
          // even when nonzero IBKR rows net to zero.
          if (ibkrEvidence.length) {
            const first = rows[0]!;
            ibkrSkippedGroups.push({
              setId: first.setId,
              lookupSymbol: `skipped:${first.line}:${key}`,
              symbol: first.symbol,
              ticker: first.ticker,
              isin: first.isin,
              exchange: first.exchange,
              currency: rows.find((row) => row.currency)?.currency ?? null,
              listingCurrency: first.listingCurrency,
              sharedCurrency: first.sharedCurrency,
              evidence: ibkrEvidence,
              line: first.line,
            });
          }
          continue;
        }
        // Another lookup key can still resolve to this ticker. Keep per-scope evidence
        // and explicit venue constraints in the aggregate without changing its lookup hints.
        if (lotVenues.size) {
          const venues = merged.position.lines.flatMap((line) => lotVenues.get(line)?.constraints ?? []);
          if (venues.length) merged.position.ibkrLotVenues = [...new Set(venues)];
        }
        const mergedExchangeVenue = ibkrVenue(merged.position.exchange);
        const mergedExchangeId = mergedExchangeVenue ? ibkrVenueIdentity(mergedExchangeVenue) : "";
        const symbolVenues = rowVenues.filter((venue) => venue && venue !== mergedExchangeId);
        if (symbolVenues.length) merged.position.ibkrSymbolVenues = symbolVenues;
        if (ibkrEvidence.length) merged.position.ibkrEvidence = ibkrEvidence;
        // One ISIN on two listings is two positions, each looked up on its own under a key of its own.
        if (groups.length > 1) {
          const tag = listingTag(merged.position);
          const own = tag && !tags.has(tag) ? tag : [tag, `LINE${merged.position.lines[0]}`].filter(Boolean).join("/");
          merged.position.lookupSymbol = `${key}@${own}`;
          tags.add(own);
        }
        positions.push(merged.position);
      }
    }
    if (positions.length === 0 && skipped.length === 0) throw new PositionsFileError("The positions table has no rows.", "empty");
    skipped.sort((left, right) => left.line - right.line);
    // Deduplicate exact zero-summary evidence (capping identical repeated-header copies at 2 distinct sections)
    // without silently dropping distinct scopes, missing fields, or listings.
    const seenZeroEvidence = new Set<string>();
    const zeroSectionsByBase = new Map<string, Set<number>>();
    const ibkrZeroSummaries: IbkrZeroSummary[] = [];
    for (const row of zeroIbkrSummaries) {
      const venues = [...new Set(ibkrRowVenueConstraints(row).map(ibkrVenueIdentity))].sort();
      const identity = JSON.stringify([
        row.symbol, row.ticker, row.ibkr.normSymbol, row.isin, row.ibkr.conid,
        row.exchange, row.currency, row.listingCurrency, !!row.sharedCurrency, venues,
      ]);
      const baseKey = `${ibkrScopeKeyWithoutSection(row.ibkr.scope)}\0${identity}`;
      let sections = zeroSectionsByBase.get(baseKey);
      if (!sections) {
        sections = new Set<number>();
        zeroSectionsByBase.set(baseKey, sections);
      }
      if (!sections.has(row.ibkr.scope.section)) {
        if (sections.size >= 2) continue;
        sections.add(row.ibkr.scope.section);
      }
      const evidenceKey = `${ibkrScopeKey(row.ibkr.scope)}\0${identity}`;
      if (seenZeroEvidence.has(evidenceKey)) continue;
      seenZeroEvidence.add(evidenceKey);
      ibkrZeroSummaries.push({
        setId: row.setId,
        lookupSymbol: `zero:${row.line}:${row.lookupSymbol}`,
        symbol: row.symbol,
        ticker: row.ticker,
        normSymbol: row.ibkr.normSymbol,
        isin: row.isin,
        conid: row.ibkr.conid,
        exchange: row.exchange,
        currency: row.currency,
        venues,
        listingCurrency: row.listingCurrency,
        sharedCurrency: row.sharedCurrency,
        scope: row.ibkr.scope,
        line: row.line,
      });
    }
    if (ibkrZeroSummaries.length > 0 && (positions.some((p) => !!p.ibkrEvidence?.length) || ibkrSkippedGroups.length > 0)) {
      const distinctZeroLookups = new Set(ibkrZeroSummaries.map(ibkrZeroLookupKey)).size;
      if (distinctZeroLookups > MAX_IBKR_ZERO_SUMMARY_LOOKUPS) {
        throw new PositionsFileError(
          `The IBKR file lists ${distinctZeroLookups.toLocaleString("en-US")} distinct zero-share summary listings alongside open positions, and validation takes at most ${MAX_IBKR_ZERO_SUMMARY_LOOKUPS.toLocaleString("en-US")}. Filter out closed zero positions or export one level of detail.`,
          "too-many",
        );
      }
    }
    if (ibkrZeroSummaries.length) zeroSummariesByPositions.set(positions, ibkrZeroSummaries);
    if (ibkrSkippedGroups.length) skippedGroupsByPositions.set(positions, ibkrSkippedGroups);
    return {
      layout,
      positions,
      skipped,
      ...(ibkrZeroSummaries.length ? { ibkrZeroSummaries } : {}),
      ...(ibkrSkippedGroups.length ? { ibkrSkippedGroups } : {}),
    };
  } catch (error) {
    if (error instanceof IbkrScopeWorkLimitError) {
      throw new PositionsFileError(error.message, "too-many");
    }
    throw error;
  }
}
