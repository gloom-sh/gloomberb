import { Button, Icon, PaneLinkMenu, usePaneLinkMenuEntry } from "../../../../../components";
import { t } from "../../../../../i18n";
import { colors } from "../../../../../theme/colors";
import { Box, Span, Text, TextAttributes, useUiCapabilities } from "../../../../../ui";
import { formatDay, withoutPaddedDays } from "../../../../../utils/day-format";
import { displayWidth, truncateToDisplayWidth } from "../../../../../utils/format";
import { wrapTextLines } from "../../../../../utils/text-wrap";
import type { NewsPreview } from "../../../markets/news/overview-headlines";
import type { AskFeedCard } from "../../../shared/signals/signal-feed";
import { signalPreviewLine } from "../../../shared/signals/signal-summary";
import { overviewText } from "./figure-labels";
import { OverviewLink } from "./links";
import { quoteText } from "./quote-labels";

const CLAMP_STYLE = { minWidth: 0, display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden" } as const;

/** The source sits a letter off its headline, and starts the line it wraps to. */
const SOURCE_STYLE = { display: "inline-block", marginRight: "1ch" } as const;

export interface ChangeRow {
  id: string;
  when: string;
  source: string;
  text: string;
  action: string;
  open: () => void;
  expanded?: boolean;
  read?: boolean;
}

/** Narrower than this a headline needs the whole row, its day and source above it. */
const DAY_BESIDE_MIN = 56;

function Change({ item, width, dayWidth }: { item: ChangeRow; width: number; dayWidth: number }) {
  const { nativePaneChrome: native } = useUiCapabilities();
  const { id, source, text, action, open, expanded } = item;
  const narrow = width < 86;
  const beside = narrow && width >= DAY_BESIDE_MIN;
  const when = narrow ? withoutPaddedDays(item.when) : item.when;
  const label = [when, source, text, action].join(" · ");
  usePaneLinkMenuEntry(id, label, open);
  const actionWidth = 2;
  const sourceWidth = narrow ? Math.max(1, width - displayWidth(when) - actionWidth - 3) : 17;
  const textWidth = narrow ? width : width - 12 - sourceWidth - actionWidth - 4;
  const meta = <Box flexDirection="row" gap={1} alignItems="center">
    <Box width={narrow ? undefined : 11}><Text fg={colors.textDim}>{when}</Text></Box>
    <Box width={narrow ? undefined : sourceWidth}>
      <Text fg={colors.textDim} title={source}>{truncateToDisplayWidth(source, sourceWidth)}</Text>
    </Box>
  </Box>;
  if (beside) {
    // The day in a column of its own; the source follows the headline, so a story takes two rows, not three.
    const room = width - dayWidth - actionWidth - 4;
    const lines = wrapTextLines(`${text}  ${source}`, room, 2);
    const ink = item.read ? colors.textDim : colors.text;
    return <Button label={label} title={label} variant="plain" compact flush height={native ? "auto" : lines.length}
      stopPropagation expanded={expanded} onPress={open}>
      <Box width={native ? "100%" : width} flexDirection="row" gap={2} style={native ? { textAlign: "left", minWidth: 0 } : undefined}>
        <Box width={dayWidth} flexShrink={0}><Text fg={colors.textDim}>{when}</Text></Box>
        <Box minWidth={0} flexGrow={1} flexBasis={0} flexDirection="column">
          {native ? <Text fg={ink} wrapText wrapMode="word" style={CLAMP_STYLE}>{text}{" "}<Span fg={colors.textDim} style={SOURCE_STYLE}>{source}</Span></Text>
            : lines.map((line, index) => <Text key={index} fg={ink}>{line}</Text>)}
        </Box>
        <Icon name={expanded == null ? "open" : expanded ? "sort-up" : "chevron-down"} color={colors.borderFocused} />
      </Box>
    </Button>;
  }
  const target = <Icon name={expanded == null ? "open" : expanded ? "sort-up" : "chevron-down"} color={colors.borderFocused} />;
  const headline = <Text fg={item.read ? colors.textDim : colors.text} wrapText={!!native} wrapMode="word"
    style={native ? CLAMP_STYLE : undefined}>
    {native ? text : truncateToDisplayWidth(text, textWidth)}
  </Text>;
  return <Button label={label} title={label} variant="plain" compact flush height={native ? "auto" : narrow ? 2 : 1}
    stopPropagation expanded={expanded} onPress={open}>
    <Box width={native ? "100%" : width} flexDirection={narrow ? "column" : "row"}
      style={native ? { textAlign: "left", minWidth: 0 } : undefined}>
      {narrow ? <>
        <Box flexDirection="row" alignItems="center" justifyContent="space-between">{meta}{target}</Box>
        {headline}
      </> : <>
        {meta}
        <Box minWidth={0} marginX={2} flexGrow={1} flexBasis={0}>{headline}</Box>
        {target}
      </>}
    </Box>
  </Button>;
}

/** Reserve a row for each source before filling any leftover room with news or another signal. */
export function WhatChanged({ news, cards, openSignals, revenue, width, featured, ask }: {
  news?: NewsPreview;
  featured?: AskFeedCard;
  ask?: () => void;
  cards: AskFeedCard[];
  openSignals: (id?: string) => void;
  revenue?: ChangeRow;
  width: number;
}) {
  const { nativePaneChrome: native } = useUiCapabilities();
  const direct = cards.filter((card) => !card.about && card.id !== featured?.id);
  const signals = direct.slice(0, 3).map((card): ChangeRow => ({
    id: card.id, when: formatDay(card.day, card.day.slice(0, 4) === String(new Date().getFullYear()) ? "no-year" : "full"), source: card.research?.family ?? t("Signal"),
    text: signalPreviewLine(card), action: card.locked ? t("Preview") : overviewText("Evidence"), open: () => openSignals(card.id),
  }));
  // For the same reporting day, prefer a complete observation over a cut-off transcript.
  const lead = signals[0];
  const compact = signals.findIndex((item) => item.when === lead?.when && displayWidth(item.text) <= 56);
  if (compact > 0) signals.unshift(signals.splice(compact, 1)[0]!);
  const headlines = news?.rows ?? [];
  const items = [signals[0], headlines[0], ...headlines.slice(1), ...signals.slice(1)]
    .filter((item): item is ChangeRow => !!item).slice(0, revenue ? 2 : 3);
  if (revenue) items.push(revenue);
  if (!items.length) return null;
  const dayWidth = Math.max(...items.map((item) => displayWidth(withoutPaddedDays(item.when))));
  return <PaneLinkMenu>
    <Box flexDirection="column" data-gloom-role="overview-changes"
      style={native ? { gap: width < 86 ? "var(--gloom-space-sm)" : "var(--gloom-space-xs)" } : undefined}>
      <Box flexDirection="row" alignItems="center" gap={width >= 65 ? 3 : 2} flexWrap="wrap">
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{quoteText("What changed")}</Text>
        <Box flexGrow={1} />
        {!featured && ask && <OverviewLink label={t("Ask Gloom")} onPress={ask} />}
        {!featured && signals.length > 0 && <OverviewLink label={t("Signals")} onPress={() => openSignals()} plain />}
        {headlines.length > 0 && news && <Box flexDirection="row" gap={1}>
          <OverviewLink label={t("News")} onPress={news.openAll} plain />
          {news.delay && <Text fg={colors.textDim}>{news.delay}</Text>}
        </Box>}
      </Box>
      {items.map((item) => <Change key={item.id} width={width} dayWidth={dayWidth} item={item} />)}
    </Box>
  </PaneLinkMenu>;
}
