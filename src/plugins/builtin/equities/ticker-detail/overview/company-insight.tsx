import { useCallback, useState, type ReactNode } from "react";
import { usePaneMenuItems } from "../../../../../components";
import { Button } from "../../../../../components/ui";
import { t, tc, tf } from "../../../../../i18n";
import { getLanguage } from "../../../../../i18n";
import { useAppLanguage } from "../../../../../i18n/react";
import { useAppSelector } from "../../../../../state/app/context";
import { blendHex } from "../../../../../theme/colors";
import { useThemeColors } from "../../../../../theme/theme-context";
import { shortCompanyName } from "../../../../../tickers/company-name";
import type { FinancialStatement } from "../../../../../types/financials";
import type { TickerRecord } from "../../../../../types/ticker";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../../ui";
import { displayTickerKey } from "../../../../../utils/exchanges";
import { displayWidth, formatCompact, truncateToDisplayWidth } from "../../../../../utils/format";
import { formatDay } from "../../../../../utils/day-format";
import { getSharedRegistry } from "../../../../registry";
import { usePluginAppActions } from "../../../../runtime";
import { useOpenFilingLink } from "../../../shared/open-filing";
import type { NewsPreview } from "../../../markets/news/overview-headlines";
import type { AskFeedCard } from "../../../shared/signals/signal-feed";
import { WhatChanged } from "./changes";
import { overviewText } from "./figure-labels";
import { FINANCIALS } from "./model";
import type { OverviewFunctionLink } from "./types";
import { useSales } from "./use-sales";

const ASK = "askg-pane";
const reading = { fontFamily: "var(--gloom-font-reading)", fontSize: "var(--gloom-type-body)", lineHeight: 1.4 } as const;

type Growth = NonNullable<ReturnType<typeof useSales>["growth"]>;

function SalesBar({ growth, width, down }: { growth: Growth; width: number; down: boolean }) {
  const colors = useThemeColors();
  const native = useUiCapabilities().nativePaneChrome;
  const accent = blendHex(down ? colors.marketDown : colors.marketUp, colors.textBright, 0.45);
  const parts = growth.parts.filter((part) => part.percent > 0)
    .map((part) => part.label === "Other" ? { ...part, label: t("Other") } : part);
  const inks = [accent, colors.text, colors.textMuted];
  const stacked = width < parts.length * 9;
  const room = stacked ? width : Math.floor((width - parts.length + 1) / parts.length);
  const labels = parts.map(({ label, percent }) => `${label} ${percent}%`);
  const truncate = displayWidth(labels.join(" ")) > width;
  return (
    <Box flexDirection="column" gap={0} flexShrink={0} data-gloom-role="sales-contributions">
      <Box flexDirection="row" height={1} alignItems="center" style={native ? { gap: "calc(var(--gloom-space-xs) / 2)" } : undefined}>
        {parts.map((part, i) => <Box key={i} flexBasis={0} flexGrow={part.share * 100} backgroundColor={inks[i]}
          height={1} style={native ? { height: "var(--gloom-space-sm)" } : undefined} />)}
      </Box>
      <Box flexDirection={stacked ? "column" : "row"} justifyContent="space-between">
        {parts.map(({ label, percent }, i) => {
          const suffix = ` ${percent}%`;
          return <Text key={i} fg={inks[i]}>{truncate ? truncateToDisplayWidth(label, Math.max(1, room - suffix.length)) + suffix : labels[i]}</Text>;
        })}
      </Box>
    </Box>
  );
}

export function CompanyInsight({ ticker, statements, name, onOpen, width, news, cards, featured, openSignals, children }: {
  news?: (width: number, preview?: (news: NewsPreview) => ReactNode) => ReactNode;
  cards: AskFeedCard[];
  featured?: AskFeedCard;
  openSignals: (id?: string) => void;
  children: (driver?: { term: string; year: number }) => ReactNode;
  ticker: TickerRecord;
  statements?: FinancialStatement[];
  name: string;
  onOpen: (link: OverviewFunctionLink) => void;
  width: number;
}) {
  useAppLanguage();
  const { createPaneFromTemplate } = usePluginAppActions();
  const { nativePaneChrome: native } = useUiCapabilities();
  const colors = useThemeColors();
  const { move, growth, source } = useSales(ticker, statements);
  const [expanded, setExpanded] = useState(false);
  const [showSales, setShowSales] = useState(false);
  const symbol = displayTickerKey(ticker.metadata.ticker);
  const short = shortCompanyName(name);
  const company = short && displayWidth(short) <= 21 ? short : symbol;
  const primary = growth?.parts[0];
  const second = growth?.parts[1];
  const down = !!move && move.change < 0;
  const change = down ? "decline" : "growth";
  const registry = getSharedRegistry();
  const disabled = useAppSelector((state) => state.config.disabledPlugins);
  const canAsk = registry?.paneTemplates.has(ASK) && !registry.getDisabledPaneTemplateOwner(ASK, disabled);
  const openFiling = useOpenFilingLink();
  const readSource = useCallback(() => {
    if (source) openFiling(source.url, { symbol, accession: source.accession });
    else onOpen(FINANCIALS);
  }, [source, symbol, openFiling, onOpen]);
  const askLabel = primary
    ? tf(down ? "Ask what drove {segment} decline" : "Ask what drove {segment} growth", { segment: primary.label })
    : move ? t("Ask what changed") : tf("Ask about {symbol}", { symbol });
  const ask = useCallback(() => createPaneFromTemplate(ASK, {
    arg: move ? `What drove ${symbol}’s ${primary ? primary.label + " " : ""}revenue ${change} between the years ending ${move.from} and ${move.to}? Cite the filings.`
      : `What changed for ${symbol} since its last earnings report? Cite the sources.`,
  }), [createPaneFromTemplate, move, symbol, primary, change]);
  const toggle = useCallback(() => { setShowSales(true); setExpanded((value) => !value); }, []);
  const mathLabel = t(expanded ? "Hide math" : "See the math");
  const report = source ? `${company} ${source.form}` : t("Statements");
  usePaneMenuItems("overview:insight", () => [
    ...(move ? [{ id: "view-source", label: tf("Open {label}", { label: report }), onSelect: readSource },
      { id: "sales-math", label: mathLabel, onSelect: toggle }] : []),
    ...(canAsk ? [{ id: "ask-company", label: askLabel, onSelect: ask }] : []),
  ], [ask, askLabel, canAsk, mathLabel, move, readSource, report, toggle]);
  const money = (value: number, exact = false) => {
    const number = Math.abs(value);
    const locale = getLanguage();
    const localized = locale === "zh-CN" || locale === "zh-TW";
    const scale = [[1e12, "T"], [1e9, "B"], [1e6, "M"]] as const;
    const unit = scale.find(([divisor]) => number >= divisor);
    const formatted = exact ? number.toLocaleString("en-US", { maximumFractionDigits: 2 })
      : localized ? formatCompact(number, { locale })
        : unit ? (number / unit[0]).toFixed(1) + unit[1] : formatCompact(number, { locale });
    return move?.currency === "USD" ? "$" + formatted : formatted + " " + move?.currency;
  };
  const total = move ? move.current - move.prior : 0;
  const headline = primary
    ? tf(down ? "{segment} drove {percent}% of {company}’s sales decline." : "{segment} drove {percent}% of {company}’s sales growth.",
      { segment: primary.label, percent: primary.percent, company })
    : move ? tf(down ? "{company}’s annual revenue fell {percent}%." : "{company}’s annual revenue rose {percent}%.",
      { company, percent: Math.abs(move.change).toFixed(1) }) : "";
  let summary = "";
  if (move && primary) {
    const sales = tf(down ? "{company}’s annual sales fell by {total}." : "{company}’s annual sales rose by {total}.",
      { company, total: money(total) });
    const contribution = { segment: primary.label, amount: money(primary.current - primary.prior) };
    const breakdown = second && second.label !== "Other"
      ? tf(down
        ? "{segment} accounted for {amount} of that decline and {second} for {otherAmount}."
        : "{segment} accounted for {amount} of that increase and {second} for {otherAmount}.",
      { ...contribution, second: second.label, otherAmount: money(second.current - second.prior) })
      : tf(down ? "{segment} accounted for {amount} of that decline." : "{segment} accounted for {amount} of that increase.",
        contribution);
    summary = `${sales} ${breakdown}`;
  } else if (move) {
    summary = tf(down
      ? "Revenue went from {prior} to {current}, a decrease of {amount}."
      : "Revenue went from {prior} to {current}, an increase of {amount}.",
    { prior: money(move.prior), current: money(move.current), amount: money(total) });
  }
  const shortAsk = primary ? tf("Ask about {symbol}", { symbol: primary.label }) : "Ask Gloom";
  const buttonRoom = width - (move && width >= 32 ? 19 : 3);
  const askText = [`✧ ${askLabel}`, shortAsk, "Ask Gloom"].find((item) => displayWidth(item) <= buttonRoom) ?? tc("research", "Ask");
  const period = growth ? tf("FY {to} vs FY {from}", { to: growth.year, from: growth.year - 1 })
    : move ? tf("{to} vs {from}", { to: move.to.slice(0, 7), from: move.from.slice(0, 7) }) : "";
  const sourceLabel = displayWidth(period + report) + 4 <= width ? report : source?.form ?? "FA";
  const changes = (preview?: NewsPreview) => <WhatChanged width={width} news={preview} cards={cards} featured={featured} ask={canAsk && !showSales ? ask : undefined} openSignals={openSignals}
    revenue={move ? {
      id: "sales", when: growth ? "FY " + growth.year : formatDay(move.to), source: source?.form ?? t("Annual"), text: headline,
      action: growth ? t("Revenue mix") : overviewText("Revenue"), expanded: showSales, open: () => setShowSales(!showSales),
    } : undefined} />;
  return <>
    {news ? news(width, changes) : changes()}
    {move && showSales && <Box flexDirection="column" flexShrink={0} data-gloom-role="company-insight"
      style={native ? { gap: "var(--gloom-space-sm)" } : undefined}>
      <Box flexDirection={width < displayWidth(period + sourceLabel) + 4 ? "column" : "row"} justifyContent="space-between" alignItems="center">
        <Text fg={colors.textDim}>{period}</Text>
        <Button compact flush variant="plain" stopPropagation label={report} onPress={readSource}>
          <Text fg={colors.text} attributes={TextAttributes.UNDERLINE}>{sourceLabel} ↗</Text>
        </Button>
      </Box>
      <Text wrapText fg={colors.text} style={native ? reading : undefined}>{summary}</Text>
      {growth && <SalesBar growth={growth} width={width} down={down} />}
      <Box flexDirection={width < 32 ? "column" : "row"} gap={1} alignItems="stretch">
        {canAsk && <Box flexGrow={1} flexShrink={1} minWidth={0}>
          <Button variant="secondary" height={native ? 1.75 : 1} label={askLabel} displayLabel={askText} title={askLabel} stopPropagation onPress={ask} />
        </Box>}
        <Button variant="secondary" height={native ? 1.75 : 1} label={mathLabel} expanded={expanded} stopPropagation onPress={toggle} />
      </Box>
      {expanded && (
        <Box flexDirection="column" gap={0}>
          <Text wrapText fg={colors.textDim}>{tf("Annual revenue · {to} vs {from}", { to: move.to, from: move.from })}</Text>
          <Text wrapText fg={colors.text}>{`${money(move.current, true)} − ${money(move.prior, true)} = ${down ? "−" : ""}${money(total, true)}`}</Text>
          {!growth && <Text wrapText fg={colors.text}>
            {`${down ? "−" : ""}${money(total, true)} ÷ ${money(move.prior, true)} ≈ ${move.change.toFixed(1)}%`}
          </Text>}
          {growth?.parts.map((part, i) => <Text key={i} wrapText fg={colors.text}>
            {`${part.label === "Other" ? t("Other") : part.label}  (${money(part.current, true)} − ${money(part.prior, true)}) ÷ ${down ? "−" : ""}${money(total, true)} ≈ ${part.percent}%`}
          </Text>)}
          {growth?.parts.some((part) => part.label === "Other") && <Text wrapText fg={colors.textDim}>{t("Other is the net change outside the named lines.")}</Text>}
          <Button variant="plain" flush compact stopPropagation label={t("View annual statements")} onPress={() => onOpen(FINANCIALS)} />
        </Box>
      )}
    </Box>}
    {children(primary && growth ? { term: primary.label, year: growth.year } : undefined)}
  </>;
}
