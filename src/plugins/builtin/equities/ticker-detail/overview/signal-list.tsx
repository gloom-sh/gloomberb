import { Button, Icon } from "../../../../../components";
import { signedMoveColor } from "../../../../../components/market-board";
import { t } from "../../../../../i18n";
import { useAppLanguage } from "../../../../../i18n/react";
import type { AppLanguage } from "../../../../../i18n";
import { useThemeColors } from "../../../../../theme/theme-context";
import { shortCompanyName } from "../../../../../tickers/company-name";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../../ui";
import { formatDay } from "../../../../../utils/day-format";
import { displayWidth } from "../../../../../utils/format";
import { feedCardLine, RELATION_WORDS, signalCompanyName, type AskFeedCard } from "../../../shared/signals/signal-feed";
import { signalObservation } from "../../../shared/signals/signal-summary";

type Item = { card: AskFeedCard; summary: ReturnType<typeof signalObservation>; lead: string };
type Group = { title: string; caption: string; day: string; items: Item[]; sales: boolean };

function companyLabel(card: AskFeedCard) {
  return card.about ? shortCompanyName(signalCompanyName(card.about)) || card.about.symbol : card.symbol;
}

/** A comparison needs the same metric, reporting month and publication day.
 * Keep the feed's rank within each group. Never mix history with current data. */
function groupsFor(cards: AskFeedCard[], historical: boolean, language: AppLanguage) {
  const groups = new Map<string, Group>();
  for (const card of cards) {
    const { about, relation, day } = card;
    const summary = signalObservation(card, language);
    const role = RELATION_WORDS[relation];
    const sales = !!(about && role && summary && "figure" in summary && card.research?.action?.kind === "monthly");
    const title = sales && summary ? summary.topic : companyLabel(card);
    const caption = !sales && about ? [about.symbol, role && t(role)].filter(Boolean).join(" · ") : "";
    const key = sales ? [day, title] : [day, about?.symbol, about?.exchange, relation];
    const id = JSON.stringify(key);
    const group = groups.get(id) ?? { title, day, caption, items: [], sales };
    group.items.push({ card, summary, lead: sales ? companyLabel(card) : summary?.topic ?? card.line });
    groups.set(id, group);
  }
  const result = [...groups.values()];
  for (const group of result) {
    // Lift a fiscal period into the heading only if it applies to every row.
    const period = /^(Q[1-4] FY\d{4}) /.exec(group.items[0]?.summary?.topic ?? "")?.[1];
    if (group.sales || !period || group.items.length < 2 || !group.items.every(({ summary }) => summary?.topic.startsWith(period + " "))) continue;
    group.title += " · " + period;
    for (const item of group.items) {
      const topic = item.lead.slice(period.length + 1).replace(/^· /, "");
      item.lead = topic.replace(/^revenue \((.+)\)$/, "$1 revenue").replace(/^[a-z]/, (letter) => letter.toUpperCase());
      if (topic === "revenue" && item.card.research?.action?.kind === "kpis") item.lead = "Revenue growth";
    }
  }
  if (!historical) result.sort((a, b) => Number(!!a.items[0]?.card.about) - Number(!!b.items[0]?.card.about));
  return result;
}

function SignalFact({ item, width, sales, pick }: {
  item: Item; width: number; sales: boolean; pick: (id: string) => void;
}) {
  const colors = useThemeColors();
  const native = useUiCapabilities().nativePaneChrome;
  const { card, summary, lead } = item;
  const about = card.about;
  const label = [formatDay(card.day), feedCardLine(card)].join(" · ");
  const figure = summary && "figure" in summary ? summary.figure : "";
  const quote = summary && "quote" in summary ? summary.quote : "";
  const comparison = summary && "comparison" in summary ? summary.comparison : "";
  const caption = comparison === "year over year" ? "YoY" : comparison
    .replace(/^Shares (up|down) ([\d,.]+%) over (\d+) months? to /, (_, move, pct, months) =>
      "Shares " + (move === "up" ? "+" : "−") + pct + " · " + months + "M to ")
    .replace(/ in ([\d.]+) years?$/, " in $1y");
  const sign = figure.startsWith("+") ? 1 : /^[−-]/.test(figure) ? -1 : 0;
  // A wider spread is worse credit, and the CDS pane colours it so.
  const ink = sign ? signedMoveColor(sign, card.research?.action?.kind === "cds" ? "up" : "down", colors) : colors.textBright;
  const role = RELATION_WORDS[card.relation];
  const reading = native ? { fontFamily: "var(--gloom-font-reading)", lineHeight: 1.4, minWidth: 0 } : undefined;
  // Reserve the ticker, relationship, figure and comparison before laying out the name.
  const twoRows = sales && (width < 85 || displayWidth(lead) > width - 63
    || displayWidth(about?.symbol ?? "") > 7 || displayWidth(role ? t(role) : "") > 10);
  const stack = !sales && !!figure && displayWidth(lead + figure + caption) + 7 > width;
  return <Button label={label} title={label} height="auto" variant="plain" compact flush stopPropagation onPress={() => pick(card.id)}>
    <Box flexDirection="row" alignItems="center" gap={1} width={native ? "100%" : width}
      style={native ? { textAlign: "left", paddingBlock: "var(--gloom-space-xs)" } : undefined}>
      <Box flexGrow={1} flexBasis={0} minWidth={0} flexDirection="column"
        style={native ? { gap: "var(--gloom-space-xs)" } : undefined}>
        <Box flexDirection={stack ? "column" : "row"} gap={stack ? 0 : 1} alignItems={stack ? "flex-start" : "center"}>
          <Box flexDirection="row" minWidth={0} flexGrow={stack ? 0 : 1} flexBasis={stack ? undefined : 0} gap={1} alignItems="center">
            {quote && <Icon name="quote" color={colors.borderFocused} />}
            <Text fg={quote ? colors.borderFocused : sales ? colors.textBright : colors.text}
              wrapText wrapMode="word" style={reading} attributes={sales || quote ? TextAttributes.BOLD : undefined}>{lead}</Text>
          </Box>
          {sales && about && !twoRows && <>
            <Text width={7} fg={colors.textMuted}>{about.symbol}</Text>
            <Text width={10} fg={colors.textDim}>{role && t(role)}</Text>
          </>}
          {figure && <Box flexDirection="row" alignItems="center" columnGap={1} rowGap={native ? 1 : 0} minWidth={0} flexShrink={stack ? 1 : 0} flexWrap="wrap">
            <Box flexDirection="row" justifyContent="flex-end" width={sales && !twoRows ? 9 : undefined}><Text fg={ink} attributes={TextAttributes.BOLD}>{figure}</Text></Box>
            {caption && !(sales && twoRows) && <Box width={sales ? 32 : undefined} marginLeft={sales ? 1 : 0} minWidth={0}>
              <Text fg={colors.textDim} wrapText wrapMode="word">{caption}</Text>
            </Box>}
          </Box>}
        </Box>
        {twoRows && about && <Box flexDirection="row" columnGap={1} rowGap={native ? 1 : 0} flexWrap="wrap" justifyContent="space-between">
          <Text fg={colors.textMuted}>{role && t(role)} · {about.symbol}</Text>
          <Text fg={colors.textDim} wrapText wrapMode="word">{caption}</Text>
        </Box>}
        {quote && <Text fg={colors.text} wrapText wrapMode="word" style={reading}>{quote}</Text>}
      </Box>
      <Icon name="chevron-right" color={colors.textMuted} />
    </Box>
  </Button>;
}

export function SignalGroups({ cards, width, pick, historical = false }: {
  cards: AskFeedCard[]; width: number; pick: (id: string) => void; historical?: boolean;
}) {
  const colors = useThemeColors();
  const native = useUiCapabilities().nativePaneChrome;
  const language = useAppLanguage();
  const groups = groupsFor(cards, historical, language);
  const section = ({ title, day, caption, sales, items }: Group, space: number) => (
    <Box key={items[0]!.card.id} flexDirection="column" flexShrink={0} marginBottom={1}
      style={native ? { gap: "var(--gloom-space-xs)", marginBottom: "var(--gloom-space-lg)" } : undefined}>
      <Box flexDirection="row" alignItems="center" flexWrap="wrap" columnGap={1} rowGap={native ? 1 : 0}>
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapText>{title}</Text>
        {caption && <Text fg={colors.textDim}>{caption}</Text>}
        <Box flexGrow={1} />
        <Text fg={colors.textMuted}>{formatDay(day, !historical && day.slice(0, 4) === String(new Date().getFullYear()) ? "no-year" : "full")}</Text>
      </Box>
      {items.map((item) => <SignalFact key={item.card.id} item={item} width={space} sales={sales} pick={pick} />)}
    </Box>
  );
  const sales = groups.filter((group) => group.sales);
  if (native && !historical && width >= 148 && sales.length && sales.length < groups.length) {
    const right = Math.floor(width * 0.6);
    return <Box flexDirection="row" alignItems="flex-start" gap={4}>
      <Box flexDirection="column" flexGrow={1} flexBasis={0} minWidth={0}>
        {groups.filter((group) => !group.sales).map((group) => section(group, width - right - 4))}
      </Box>
      <Box flexDirection="column" width={right}>
        {sales.map((group) => section(group, right))}
      </Box>
    </Box>;
  }
  return <>{groups.map((group) => section(group, width))}</>;
}
