import { useState, type ReactNode } from "react";
import { PaneLinkMenu } from "../../../../../components";
import { t } from "../../../../../i18n";
import type { FxRateObservation } from "../../../../../market-data/hooks";
import { useRemoteUiNode } from "../../../../../remote/semantic-tree";
import { baseCurrencyFiguresNote } from "../../../../../utils/fundamentals";
import { colors } from "../../../../../theme/colors";
import type { TickerInstrumentKind } from "../../../../../types/instrument";
import type { TickerRecord } from "../../../../../types/ticker";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../../ui";
import { formatDay } from "../../../../../utils/day-format";
import { displayTickerKey, publicTickerKey } from "../../../../../utils/exchanges";
import { displayWidth } from "../../../../../utils/format";
import { mayBeUsEquityOrFundTicker } from "../../../../../utils/sec";
import { CompanyQuestions } from "./company-questions";
import { FundamentalsGrid, fundamentalsCurrencyGridColumns, shownFundamentalsConversions } from "./components";
import { figureLabel, figureShortLabel, overviewText, presentedFigure } from "./figure-labels";
import { OverviewLink } from "./links";
import { FINANCIALS, HOLDERS } from "./model";
import type { OtherListingItem } from "./other-listings";
import { OtherListingsSection } from "./other-listings-section";
import type { OverviewFunctionLink, StatField } from "./types";

const FINANCIAL = ["Revenue", "Income to Common Shareholders", "Net Income", "FCF", "Op Margin", "Profit Marg"];
const OWNERSHIP = ["Shares Out", "Float", "Inst Own", "Insider Own", "Short Float"];
const EVENTS = ["Earnings", "Ex-Dividend", "Record date", "Next pay", "Last Ex", "Last Paid"];

interface Group {
  title: string;
  link?: OverviewFunctionLink;
  date?: string;
  fields: StatField[];
}

/** Presentation only. Keep the model's coverage, links, basis notes and currency conversions. */
function groupsFor(fields: StatField[], trailingEnd: string | undefined, statements: boolean) {
  const valuation: StatField[] = [], financials: StatField[] = [], ownership: StatField[] = [], events: StatField[] = [], more: StatField[] = [];
  for (const field of fields) {
    const { label } = field;
    if (OWNERSHIP.includes(label)) ownership.push(field);
    else if (FINANCIAL.includes(label)) financials.push(field);
    else if (EVENTS.includes(label)) events.push(field);
    else if (VALUATION.test(label)) valuation.push(field);
    else more.push(field);
  }
  ownership.sort((a, b) => OWNERSHIP.indexOf(a.label) - OWNERSHIP.indexOf(b.label));
  const groups: Group[] = [
    { title: "Valuation", fields: valuation },
    { title: "Financials", fields: financials, link: statements ? FINANCIALS : undefined,
      date: trailingEnd && /^\d{4}-\d{2}-\d{2}$/.test(trailingEnd) ? "TTM · " + formatDay(trailingEnd) : undefined },
    { title: "Ownership", fields: ownership, link: HOLDERS },
  ];
  return { groups: groups.filter((group) => group.fields.length), events, more };
}

const VALUATION = /^(Market Cap|P\/E|Fwd P\/E|EPS|(?:TTM |Fwd )?Div Y|5Y CDS$)/;
/** Two columns of figures, each wide enough for a label beside its value. */
const QUOTE_FIGURES_TWO_COLUMNS = 56;

/**
 * The valuation figures as the header shows them in `width` cells beside the price, a figure's note given up
 * before its value. None where one does not fit whole: Valuation then keeps its own group below.
 */
export function quoteFigures(fields: readonly StatField[], width: number, kind: TickerInstrumentKind): StatField[] {
  const colWidth = quoteFigureColumn(width);
  const taken = (field: StatField) => displayWidth(figureLabel(field.label, kind)) + 1 + displayWidth(field.value);
  const shown = fields.filter((field) => VALUATION.test(field.label)).map((field) => {
    // The label is chosen beside the value alone; the grid shows the note where it still fits.
    return { ...presentedFigure({ ...field, detail: undefined }, colWidth, kind), detail: field.detail };
  });
  return shown.every((field) => taken(field) <= colWidth) ? shown : [];
}

function quoteFigureColumn(width: number): number {
  return width >= QUOTE_FIGURES_TWO_COLUMNS ? Math.floor((width - 4) / 2) : width;
}

/** Valuation beside the price, where the header has the room (quoteFigures). */
export function QuoteFigures({ fields, width, kind, onOpen }: {
  fields: StatField[]; width: number; kind: TickerInstrumentKind; onOpen: (link: OverviewFunctionLink) => void;
}) {
  return <FundamentalsGrid fields={fields} labelText={(label) => figureLabel(label, kind)} shortLabelText={figureShortLabel} expandedLabels
    columns={width >= QUOTE_FIGURES_TWO_COLUMNS ? 2 : 1} columnGap={4} width={width} onOpenLink={onOpen} />;
}

export function CompanyFigures({ ticker, kind, name, fields, width, trailingEnd, statements, onOpen, onOpenListing, otherListings, rates, markets, driver, quoteFiguresWidth }: {
  ticker: TickerRecord;
  /** The listing's kind as the overview resolves it, which a few labels are worded by. */
  kind: TickerInstrumentKind;
  name: string;
  fields: StatField[];
  width: number;
  trailingEnd?: string;
  statements: boolean;
  onOpen: (link: OverviewFunctionLink) => void;
  onOpenListing?: (ticker: string) => void;
  otherListings: readonly OtherListingItem[];
  rates: ReadonlyMap<string, FxRateObservation>;
  markets?: (width: number, render?: (markets: ReactNode) => ReactNode) => ReactNode;
  driver?: { term: string; year: number };
  /** Cells the header shows Valuation in, beside the price: the group is not repeated here. */
  quoteFiguresWidth?: number;
}) {
  const { nativePaneChrome: native } = useUiCapabilities();
  const [active, setActive] = useState("");
  const { groups: allGroups, events, more } = groupsFor(fields, trailingEnd, statements);
  const above = quoteFiguresWidth ? allGroups.find((group) => group.title === "Valuation") : undefined;
  const groups = allGroups.filter((group) => group !== above);
  const pe = fields.find((field) => field.label === "P/E (TTM)")?.value;
  const columns = Math.min(groups.length, width >= 112 ? 3 : width >= 74 ? 2 : 1);
  const gap = width >= 110 ? 6 : 4;
  const colWidth = Math.floor((width - gap * (columns - 1)) / Math.max(1, columns));
  const rows = groups.filter((_, index) => index % columns === 0);
  const selected = active === "events" ? events : active === "more" ? more : [];
  const selectedColumns = fundamentalsCurrencyGridColumns(selected, width, !!native);
  const conversions = [
    ...(above ? shownFundamentalsConversions(quoteFigures(above.fields, quoteFiguresWidth!, kind), quoteFigureColumn(quoteFiguresWidth!), !!native, 1) : []),
    ...groups.flatMap((group) => shownFundamentalsConversions(group.fields, colWidth, !!native, 1)),
    ...shownFundamentalsConversions(selected, width, !!native, selectedColumns),
  ];
  const notes = [...new Set(conversions.map(({ nativeCurrency, currency }) => baseCurrencyFiguresNote(nativeCurrency, currency, rates)))];
  useRemoteUiNode(conversions.length ? {
    role: "report-currency-conversions", getMetadata: () => ({ conversions }),
  } : null);
  const footer = (contracts: ReactNode) => {
    const sections = [
      { id: "events", label: t("Key dates"), show: events.length },
      { id: "listings", label: t("Other listings"), show: otherListings.length },
      { id: "more", label: t("More figures"), show: more.length },
      { id: "contracts", label: t("Perpetuals"), show: contracts },
    ].filter((entry) => entry.show);
    if (!sections.length) return null;
    return <Box flexDirection="column" style={native ? { gap: "var(--gloom-space-sm)" } : undefined}>
      <Box flexDirection="row" columnGap={width >= 65 ? 4 : 2} flexWrap="wrap">
        {sections.map(({ id, label }) => <OverviewLink key={id} muted label={label} expanded={active === id}
          onPress={() => setActive(active === id ? "" : id)} />)}
      </Box>
      {selected.length > 0 && <FundamentalsGrid fields={selected} width={width}
        columns={selectedColumns} onOpenLink={onOpen} onOpenListing={onOpenListing} />}
      {active === "listings" && <OtherListingsSection items={otherListings} currentKey={publicTickerKey(ticker.metadata.ticker, ticker.metadata.exchange)}
        width={width} onOpenListing={onOpenListing} hideTitle />}
      {active === "contracts" && contracts}
    </Box>;
  };
  const style = native ? { gap: "var(--gloom-space-lg)" } : undefined;
  return <PaneLinkMenu>
    <Box flexDirection="column" gap={1} style={style}>
      {rows.map((row, i) => <Box key={row.title} flexDirection="row" gap={gap}>
        {groups.slice(i * columns, (i + 1) * columns).map(({ title, link, fields, date }) => {
          const split = columns === 2 && i === 1;
          const showDate = date && displayWidth(date + overviewText(title)) + 4 <= colWidth ? date : undefined;
          return <Box key={title} flexDirection="column" flexGrow={1} flexBasis={0} minWidth={0}
            style={native ? { gap: "var(--gloom-space-sm)" } : undefined}>
            <Box flexDirection="row" alignItems="center" justifyContent="space-between">
              {link ? <OverviewLink heading label={overviewText(title)} onPress={() => onOpen(link)} />
                : <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{overviewText(title)}</Text>}
              {showDate && <Text fg={colors.textDim}>{showDate}</Text>}
            </Box>
            <FundamentalsGrid fields={fields.map((field) => presentedFigure(field, colWidth, kind, showDate))}
              labelText={(label) => figureLabel(label, kind)} shortLabelText={figureShortLabel} expandedLabels columns={split ? 2 : 1} columnGap={gap} width={split ? width : colWidth} onOpenLink={onOpen} />
          </Box>;
        })}
      </Box>)}
      {!groups.some((group) => group.link === FINANCIALS) && statements && <Box flexDirection="row">
        <OverviewLink label={t("Financials")} onPress={() => onOpen(FINANCIALS)} />
      </Box>}
      {notes.map((note) => note && <Text key={note} fg={colors.textMuted} wrapText wrapMode="word">{note}</Text>)}
      <CompanyQuestions name={name} onOpen={onOpen} width={width} symbol={displayTickerKey(ticker.metadata.ticker)}
        us={mayBeUsEquityOrFundTicker(ticker)} driver={driver} pe={pe && /^\d[\d,.]*$/.test(pe) ? pe : undefined} />
      {markets ? markets(width, footer) : footer(null)}
    </Box>
  </PaneLinkMenu>;
}
