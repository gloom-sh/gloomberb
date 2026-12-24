import { getLanguage, type AppLanguage } from "../../../../i18n";
import { displayWidth, formatFixed, signedFixed, MISSING_VALUE, formatCompact } from "../../../../utils/format";
import { formatShortDate } from "../../../../utils/datetime-format";
import { withCurrencySign } from "../../../../market-data/market/format";
import { formatStrikeLabel } from "../../../../utils/options";
import { statDetailFits, statGridColumns, statGridRows, type StatItem } from "../../../../components/ui/stat-grid";
import type { OptionsSummary } from "./analytics";
import type { OptionsEnrichmentSnapshot } from "./enrichment-model";
import { formatIv } from "./table";
import { optionExpiryDate, optionsTemplate, optionsText } from "./display";
import type { IvStats } from "../iv-history/client";
import { closeSurfaceTag, type CloseSurfaceAtmIv } from "../vol-surface/stored";

function formatRatio(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? MISSING_VALUE : formatFixed(value, 2);
}

/** The chain's volatility, expected move and flow figures, in the order the stat band reads them. */
export function optionsSummaryItems({ spot, summary, closeSurfaceAtm, enrichment, currency, ivRank, language = getLanguage() }: {
  spot: StatItem;
  summary: OptionsSummary | null;
  closeSurfaceAtm?: CloseSurfaceAtmIv | null;
  enrichment: OptionsEnrichmentSnapshot | null;
  currency: string;
  ivRank?: { stats: IvStats | null } | null;
  language?: AppLanguage;
}): StatItem[] {
  // The chain columns draw an empty IV as a dash; a summary figure reads "--" like its neighbours.
  const iv = (value: number | null | undefined) => value == null || !(value > 0) ? MISSING_VALUE : formatIv(value);
  const whole = (value: number | null | undefined) => value == null ? MISSING_VALUE : String(Math.round(value));
  const rank = ivRank?.stats ?? null;
  const move = (amount: number | null | undefined, percent: number | null | undefined): Pick<StatItem, "value" | "detail"> =>
    amount == null || percent == null ? { value: MISSING_VALUE }
      // An index's move is in points ("pts"), which has no sign to lead with.
      : { value: /^[A-Z]{3}$/.test(currency) ? withCurrencySign(amount, currency, formatFixed(Math.abs(amount), 2)) : `${formatFixed(amount, 2)} ${currency}`.trim(),
        detail: `${formatFixed(percent, 2)}%` };
  const points = (value: number | null | undefined) => value == null ? null : signedFixed(value * 100, 2);
  const skew = points(enrichment?.skew25);
  const slope = points(enrichment?.termSlope);
  const slopeAnnualized = enrichment?.termSlopeAnnualized === true;
  // The selected expiry is the active choice in the bar above, so the slope names only the one it runs to:
  // the later expiry's IV less the selected one's. The year goes first where both share it.
  const neighbour = enrichment?.neighbourExpiration ?? null;
  const slopeTo = neighbour == null ? undefined : language === "zh-CN"
    ? optionsTemplate("to {date}", { date: optionExpiryDate(neighbour, language) }, language)
    : `to ${optionExpiryDate(neighbour, language)}`;
  const sameYear = neighbour != null && enrichment != null
    && new Date(neighbour * 1000).getUTCFullYear() === new Date(enrichment.expiration * 1000).getUTCFullYear();
  const slopeToShort = sameYear
    ? [language === "zh-CN"
      ? optionsTemplate("to {date}", { date: optionExpiryDate(neighbour!, language, { year: false }) }, language)
      : `to ${optionExpiryDate(neighbour!, language, { year: false })}`]
    : undefined;
  // A blank flow figure says why. A contract sent without a count leaves its total unknown, not zero;
  // with every contract counted, a blank ratio has no calls to divide by.
  const uncounted = (count: number, kind: "volume" | "openInterest"): Pick<StatItem, "detail" | "detailVariants"> => {
    if (language === "zh-CN") {
      return kind === "volume"
        ? {
          detail: optionsTemplate(count === 1 ? "{count} contract without a volume count" : "{count} contracts without a volume count", { count }, language),
          detailVariants: [optionsTemplate("{count} without volume", { count }, language)],
        }
        : {
          detail: optionsTemplate(count === 1 ? "{count} contract without an OI count" : "{count} contracts without an OI count", { count }, language),
          detailVariants: [optionsTemplate("{count} without OI", { count }, language)],
        };
    }
    return kind === "volume"
      ? {
        detail: `${count} ${count === 1 ? "contract" : "contracts"} without a volume count`,
        detailVariants: [`${count} without volume`],
      }
      : {
        detail: `${count} ${count === 1 ? "contract" : "contracts"} without an OI count`,
        detailVariants: [`${count} without OI`],
      };
  };
  const volumeBlank = summary && summary.expirationVolume == null && summary.uncounted.volume
    ? uncounted(summary.uncounted.volume, "volume") : {};
  const putCallVolumeBlank = summary && summary.putCallVolumeRatio == null && summary.expirationVolume != null
    ? { detail: optionsText("no call volume", language) } : {};
  const putCallOpenInterestBlank = !summary || summary.putCallOpenInterestRatio != null ? {}
    : summary.uncounted.openInterest ? uncounted(summary.uncounted.openInterest, "openInterest")
      : { detail: optionsText("no call OI", language) };
  const straddleStrike = enrichment?.expectedMove.strike ?? null;
  const straddleMatchesUniqueAtm = straddleStrike != null && summary?.atmStrike != null
    && Math.abs(straddleStrike - summary.atmStrike) <= 1e-6;
  const straddleItem = (() => {
    const base = move(enrichment?.expectedMove.straddle, enrichment?.expectedMove.straddlePercent);
    if (!base.detail || straddleStrike == null || straddleMatchesUniqueAtm) return base;
    const strikeTag = optionsTemplate("K {strike}", { strike: formatStrikeLabel(straddleStrike) }, language);
    return { ...base, detail: `${base.detail} · ${strikeTag}`, detailVariants: [`${base.detail} ${strikeTag}`, strikeTag] };
  })();
  const atmIv = summary?.atmImpliedVolatility ?? closeSurfaceAtm?.value ?? null;
  const atmFromCloseSurface = summary?.atmImpliedVolatility == null && closeSurfaceAtm != null;
  return [
    spot,
    // A close-surface ATM IV always says so, as OMON's report and every other view does: no shorter form
    // drops the tag, since a bare date ("6.8% 15 Dec") reads as a live figure. See readableFigures.
    {
      id: "atm-iv",
      label: optionsText("ATM IV", language),
      value: iv(atmIv),
      ...(atmFromCloseSurface ? {
        detail: language === "zh-CN"
          ? optionsTemplate("close surface {date}", { date: formatShortDate(closeSurfaceAtm.sessionDate, { year: false, utc: true, language }) }, language)
          : closeSurfaceTag(closeSurfaceAtm.sessionDate),
      } : {}),
    },
    { id: "hv30", label: optionsText("HV30", language), value: iv(summary?.historicalVolatility30d) },
    { id: "iv-hv", label: optionsText("IV/HV", language), value: formatRatio(summary?.impliedHistoricalRatio) },
    ...(ivRank ? [{
      id: "ivr", label: optionsText("IV30 Rank", language), value: whole(rank?.rank),
      detail: rank ? language === "zh-CN"
        ? optionsTemplate("pctl {percentile} · {date}", {
          percentile: whole(rank.percentile),
          date: formatShortDate(rank.date, { year: false, utc: true, language }),
        }, language)
        : `pctl ${whole(rank.percentile)} · ${formatShortDate(rank.date, { year: false, utc: true })}` : undefined,
    }] : []),
    { id: "straddle", label: optionsText("Straddle", language), ...straddleItem },
    { id: "sigma", label: optionsText("1σ fit", language), ...move(enrichment?.expectedMove.sigma, enrichment?.expectedMove.sigmaPercent) },
    // Their signs read only with the detail (put less call; to the later expiry): see readableFigures.
    {
      id: "skew",
      label: optionsText("Skew", language),
      value: skew == null ? MISSING_VALUE : `${skew} ${optionsText("pp", language)}`,
      detail: optionsText("25d P-C", language),
      detailVariants: [optionsText("P-C", language)],
    },
    {
      id: "slope",
      label: optionsText("Slope", language),
      value: slope == null ? MISSING_VALUE : `${slope} ${optionsText(slopeAnnualized ? "pp/y" : "pp", language)}`,
      detail: slopeTo, detailVariants: slopeToShort },
    { id: "volume", label: optionsText("Volume", language), value: summary?.expirationVolume == null ? MISSING_VALUE
      : formatCompact(summary.expirationVolume, { fixedDecimals: true, ...(language === "zh-CN" ? { locale: language } : {}) }),
      ...volumeBlank },
    { id: "pc-volume", label: optionsText("P/C vol", language), value: formatRatio(summary?.putCallVolumeRatio), ...putCallVolumeBlank },
    { id: "pc-oi", label: optionsText("P/C OI", language), value: formatRatio(summary?.putCallOpenInterestRatio), ...putCallOpenInterestBlank },
  ];
}

/**
 * The figures that read only with their detail: the skew's put less call, the
 * slope's later expiry, and a close-surface ATM IV's tag (a live ATM IV has no
 * detail, so it always fits).
 */
const READ_WITH_DETAIL = new Set(["atm-iv", "skew", "slope"]);

/**
 * The figures as the band lays them out at `columns`: one that reads only with
 * its detail, where no form of the detail fits beside it in a cell, takes a
 * whole row after the other figures rather than show a bare figure.
 */
function readableFigures(figures: StatItem[], statItems: StatItem[], width: number, columns: number): StatItem[] {
  const whole = new Set(figures.filter((item) => READ_WITH_DETAIL.has(item.id ?? "") && item.value !== MISSING_VALUE
    && !statDetailFits(statItems, width, columns, item)).map((item) => item.id));
  if (whole.size === 0) return figures;
  return [
    ...figures.filter((item) => !whole.has(item.id)),
    ...figures.filter((item) => whole.has(item.id)).map((item) => ({ ...item, wide: true })),
  ];
}

/**
 * The band with its whole-row figures in two columns each, so they share a row with the others instead of
 * leaving most of it empty. The skew takes one: its label then says what the sign is of, so it reads without
 * its detail. Null where a figure does not fit, or the band gets no shorter; two columns have no room to share.
 */
function packedBand(
  expiryCell: StatItem,
  figures: StatItem[],
  statWidth: number,
  columns: number,
  rows: number,
  language: AppLanguage,
): StatItem[] | null {
  if (columns < 3) return null;
  const named = figures.map((item) => (item.id === "skew" ? {
    ...item,
    label: optionsText("Skew P-C", language),
    detail: optionsText("25d", language),
    detailVariants: [""],
  } : item));
  const packed = [expiryCell, ...readableFigures(named, [expiryCell, ...named], statWidth, columns)]
    .map((item) => (item.wide ? { ...item, wide: undefined, span: 2 } : item));
  const fits = packed.every((item) => !item.span || statDetailFits(packed, statWidth, columns, item));
  return fits && statGridRows(packed, statWidth, columns) < rows ? packed : null;
}

/**
 * The band OMON and DES Options draw above the chain: the expiry, then the
 * figures, at `statWidth` (inside the pane's inset) in a pane `width` wide.
 */
export function optionsStatBand({ figures, expiryItem, width, statWidth, language = getLanguage() }: {
  figures: StatItem[];
  /** The selected expiry: its date as the value, its days (and Greek clock) as the detail. */
  expiryItem: StatItem;
  width: number;
  statWidth: number;
  language?: AppLanguage;
}): { columns: number; items: StatItem[] } {
  // The band keeps the chain's row budget (3, 4 or 6 rows by width). A live
  // Slope or IVR detail is the widest cell and would otherwise halve the
  // columns and push the chain down; the detail is cut short instead.
  const statRowBudget = width >= 110 ? 3 : width >= 65 ? 4 : 6;
  const figureColumns = Math.max(statGridColumns(figures, statWidth), Math.ceil(figures.length / statRowBudget));
  // The expiry leads the band, since the strip above can scroll it out of
  // view. It joins the figures as one more cell where the row budget leaves a
  // cell wide enough for all of it, and otherwise takes a row of its own so no
  // figure is squeezed. Sized for four-digit days, so the band does not
  // reflow as the chain's as-of arrives or the expiry steps.
  const cellColumns = Math.max(figureColumns, Math.ceil((figures.length + 1) / statRowBudget));
  const expiryCells = Math.max(...figures.map((item) => displayWidth(item.label)), displayWidth(expiryItem.label)) + 1
    + displayWidth(expiryItem.value) + 2 + Math.max(displayWidth("(9999d)"), displayWidth(expiryItem.detail ?? ""));
  const expiryInline = Math.floor((statWidth - 2 * (cellColumns - 1)) / cellColumns) >= expiryCells;
  const columns = expiryInline ? cellColumns : figureColumns;
  const expiryCell = expiryInline ? expiryItem : { ...expiryItem, wide: true };
  const items = [expiryCell, ...readableFigures(figures, [expiryCell, ...figures], statWidth, columns)];
  return { columns, items: packedBand(expiryCell, figures, statWidth, columns, statGridRows(items, statWidth, columns), language) ?? items };
}
