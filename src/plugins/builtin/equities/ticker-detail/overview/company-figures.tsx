import { useState, type ReactNode } from "react";
import { PaneLinkMenu } from "../../../../../components";
import { t, tf } from "../../../../../i18n";
import type { FxRateObservation } from "../../../../../market-data/hooks";
import { useRemoteUiNode } from "../../../../../remote/semantic-tree";
import { baseCurrencyFiguresNote } from "../../../../../utils/fundamentals";
import { colors } from "../../../../../theme/colors";
import type { TickerRecord } from "../../../../../types/ticker";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../../ui";
import { formatDay } from "../../../../../utils/day-format";
import { displayTickerKey, publicTickerKey } from "../../../../../utils/exchanges";
import { displayWidth } from "../../../../../utils/format";
import { mayBeUsEquityOrFundTicker } from "../../../../../utils/sec";
import { CompanyQuestions } from "./company-questions";
import { FundamentalsGrid, fundamentalsCurrencyGridColumns, shownFundamentalsConversions } from "./components";
import { OverviewLink } from "./links";
import { FINANCIALS, HOLDERS } from "./model";
import type { OtherListingItem } from "./other-listings";
import { OtherListingsSection } from "./other-listings-section";
import type { OverviewFunctionLink, StatField } from "./types";

const FINANCIAL = ["Revenue", "Income to Common Shareholders", "Net Income", "FCF", "Op Margin", "Profit Marg"];
const OWNERSHIP = ["Shares Out", "Float", "Inst Own", "Insider Own", "Short Float"];
const EVENTS = ["Earnings", "Ex-Dividend", "Record date", "Next pay", "Last Ex", "Last Paid"];
const LABELS: Record<string, string> = {
  "Market Cap": "Market cap", "Income to Common Shareholders": "Common net income", "Net Income": "Net income",
  FCF: "Free cash flow", "Op Margin": "Operating margin", "Profit Marg": "Net margin",
  "Shares Out": "Shares outstanding", "Inst Own": "Institutions", "Insider Own": "Insiders", "Short Float": "Short % of float",
  "Fwd Div Yld": "Fwd div yield", "TTM Div Yld": "TTM div yield", "Div Yield": "Div yield",
};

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
    else if (/^(Market Cap|P\/E|Fwd P\/E|EPS|(?:TTM |Fwd )?Div Y)/.test(label)) valuation.push(field);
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

function presented(field: StatField, width: number, date?: string): StatField {
  const { label, value, detail } = field;
  // Only fold a period repeated verbatim in the heading. A filed FCF may end on another day.
  const sameDate = date && Array.isArray(detail) && detail[0] === date.replace(" · ", " to ");
  const full = LABELS[label] ?? label;
  const note = typeof detail === "string" ? detail : detail?.[0];
  const fits = displayWidth(t(full)) + displayWidth(value) + 2 + (note && !sameDate ? displayWidth(note) + 1 : 0) <= width;
  const shown = label === "Shares Out" && !fits ? "Shares out" : fits ? full : label;
  return {
    ...field, label: shown,
    value: /^(Fwd )?P\/E/.test(label) && /^\d[\d,.]*$/.test(value) ? value + "×" : value,
    detail: sameDate ? undefined : detail,
  };
}

function fundLikeTicker(ticker: TickerRecord): boolean {
  return /^(ETF|FUND|MUTUAL_FUND)$/i.test(ticker.metadata.assetCategory ?? "");
}

function localizedFigureLabel(label: string, fundLike: boolean): string {
  const forwardPe = /^Fwd P\/E (.+)$/.exec(label);
  if (forwardPe) return tf("Fwd P/E {year}", { year: forwardPe[1]! });
  if (label === "Shares Out") return t(fundLike ? "fund:Shares outstanding" : "equity:Shares outstanding");
  if (label === "Float") return t(fundLike ? "fund:Float" : "Float");
  return t(label);
}

export function CompanyFigures({ ticker, name, fields, width, trailingEnd, statements, onOpen, onOpenListing, otherListings, rates, markets, driver }: {
  ticker: TickerRecord;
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
}) {
  const { nativePaneChrome: native } = useUiCapabilities();
  const [active, setActive] = useState("");
  const { groups, events, more } = groupsFor(fields, trailingEnd, statements);
  const fundLike = fundLikeTicker(ticker);
  const pe = fields.find((field) => field.label === "P/E (TTM)")?.value;
  const columns = Math.min(groups.length, width >= 112 ? 3 : width >= 74 ? 2 : 1);
  const gap = width >= 110 ? 6 : 4;
  const colWidth = Math.floor((width - gap * (columns - 1)) / Math.max(1, columns));
  const rows = groups.filter((_, index) => index % columns === 0);
  const selected = active === "events" ? events : active === "more" ? more : [];
  const selectedColumns = fundamentalsCurrencyGridColumns(selected, width, !!native);
  const conversions = [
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
          const showDate = date && displayWidth(date + t(title)) + 4 <= colWidth ? date : undefined;
          return <Box key={title} flexDirection="column" flexGrow={1} flexBasis={0} minWidth={0}
            style={native ? { gap: "var(--gloom-space-sm)" } : undefined}>
            <Box flexDirection="row" alignItems="center" justifyContent="space-between">
              {link ? <OverviewLink heading label={t(title)} onPress={() => onOpen(link)} />
                : <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{t(title)}</Text>}
              {showDate && <Text fg={colors.textDim}>{showDate}</Text>}
            </Box>
            <FundamentalsGrid fields={fields.map((field) => {
              const shown = presented(field, colWidth, showDate);
              const label = localizedFigureLabel(field.label, fundLike);
              return { ...shown, label };
            })}
              expandedLabels columns={split ? 2 : 1} columnGap={gap} width={split ? width : colWidth} onOpenLink={onOpen} />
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
