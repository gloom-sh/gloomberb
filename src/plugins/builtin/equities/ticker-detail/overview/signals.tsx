import { useState } from "react";
import { Button, DetailScrollBody, PageStackView, SectionHeading, usePaneMenuItems } from "../../../../../components";
import { useThemeColors } from "../../../../../theme/theme-context";
import { Box, Text, useUiCapabilities } from "../../../../../ui";
import { NATIVE_CLIP_STYLE } from "../../../../../components/ui/clip-style";
import { formatDay, formatDaysInText } from "../../../../../utils/day-format";
import { truncateToDisplayWidth } from "../../../../../utils/format";
import { feedCardLine, type AskFeedCard } from "../../../shared/signals/signal-feed";
import { signalPreviewLine } from "../../../shared/signals/signal-summary";
import { SignalPanel, SignalProof, useSignalPage } from "../../../shared/signals/signal-research";

function SignalRow({ card, width, onPress, full }: { full?: boolean; card: AskFeedCard; width: number; onPress: () => void }) {
  const colors = useThemeColors();
  const native = useUiCapabilities().nativePaneChrome;
  const line = feedCardLine(card);
  const label = formatDay(card.day) + " · " + line;
  const short = full ? line : signalPreviewLine(card);
  const day = formatDay(card.day, full ? "full" : "no-year");
  const multiline = native && full;
  return <Button height={multiline ? "auto" : undefined} label={label} title={label} variant="plain" compact flush stopPropagation onPress={onPress}>
    <Box flexDirection="row" gap={1} minWidth={0} style={native ? { width: "100%", textAlign: "left" } : undefined}>
      <Text fg={colors.textMuted}>{day}</Text>
      <Text fg={colors.text} wrapText={!!multiline} style={native ? { ...(!full && NATIVE_CLIP_STYLE), minWidth: 0, flex: 1, lineHeight: 1.4, fontFamily: "var(--gloom-font-reading)" } : undefined}>
        {native ? short : truncateToDisplayWidth(short, Math.max(10, width - day.length - 2))}
      </Text>
    </Box>
  </Button>;
}

export function OverviewSignals({ cards, width, openAll }: { cards: AskFeedCard[]; width: number; openAll: () => void }) {
  const [picked, setPicked] = useState("");
  const native = useUiCapabilities().nativePaneChrome;
  const direct = cards.filter((c) => !c.about);
  const lead = direct.find((c) => c.id === picked) ?? direct[0];
  const families = new Set([lead?.research?.family]);
  const rest = direct.filter((c) => {
    if (families.has(c.research?.family)) return false;
    families.add(c.research?.family);
    return true;
  }).slice(0, 2);
  usePaneMenuItems("overview:signals", () => lead ? [
    ...rest.map((card) => ({ id: card.id, label: card.line, onSelect: () => setPicked(card.id) })),
    { id: "all-signals", label: "All signals", onSelect: openAll },
  ] : [], [lead, rest, openAll]);
  if (!lead) return null;
  return <Box flexDirection="column" flexShrink={0} data-gloom-role="overview-signals"
    style={native ? { borderTop: "1px solid var(--gloom-hairline)", gap: "var(--gloom-space-sm)", paddingTop: "var(--gloom-space-md)" } : undefined}>
    <SignalPanel key={lead.id} surface="ticker" card={lead} width={width} openAll={openAll} />
    {rest.map((card) => <SignalRow key={card.id} card={card} width={width} onPress={() => setPicked(card.id)} />)}
  </Box>;
}

export function SignalList({ cards, request, width, focused }: { cards: AskFeedCard[]; request: string; width: number; focused: boolean }) {
  const colors = useThemeColors();
  const history = useSignalPage(request, "history");
  const [picked, setPicked] = useState("");
  const groups = [
    { title: "Current", items: cards.filter((c) => !c.about) },
    { title: "Related companies", items: cards.filter((c) => c.about) },
    { title: "Earlier signals", items: history.cards },
  ];
  const all = groups.flatMap((group) => group.items);
  const selected = all.find((card) => card.id === picked);
  const back = () => setPicked("");
  usePaneMenuItems("overview:signal-list", () => selected ? [] : all.map((card) => ({
    id: card.id, label: card.day + " · " + feedCardLine(card), onSelect: () => setPicked(card.id),
  })), [all, selected]);
  return <PageStackView focused={focused} detailOpen={!!selected} onBack={back} detailTitle={selected?.research?.family}
    rootContent={<DetailScrollBody resetScrollKey={request}>
      {groups.filter(({ items }) => items.length).map(({ title, items }) => (
        <Box key={title} flexDirection="column" flexShrink={0} marginBottom={1} gap={1}>
          <SectionHeading title={title} />
          {items.map((card) => <SignalRow full key={card.id} card={card} width={width} onPress={() => setPicked(card.id)} />)}
        </Box>
      ))}
      {history.pending && <Text fg={colors.textMuted}>Checking earlier signals…</Text>}
      {history.more && <Button variant="plain" label="Load earlier signals" onPress={history.more} />}
    </DetailScrollBody>}
    detailContent={selected && <DetailScrollBody resetScrollKey={picked}>
      {history.cards.includes(selected) ? <Box flexDirection="column">
        <Text wrapText fg={colors.textMuted}>{formatDay(selected.day)} · Historical</Text>
        <Text wrapText fg={colors.textBright}>{selected.line}</Text>
        <SignalProof rows={selected.research!.evidence} width={width} />
        <Text wrapText fg={colors.textDim}>{selected.research!.source} · {formatDay(selected.research!.observed)}</Text>
        <Text wrapText fg={colors.textDim}>{formatDaysInText(selected.research!.note ?? "")}</Text>
      </Box> : <SignalPanel detail key={picked} surface="ticker" card={selected} width={width} />}
    </DetailScrollBody>} />;
}
