import { useState } from "react";
import { Button, DetailScrollBody, Icon, PageStackView, SectionHeading, usePaneMenuItems } from "../../../../../components";
import { t } from "../../../../../i18n";
import { useThemeColors } from "../../../../../theme/theme-context";
import { Box, Text, useUiCapabilities } from "../../../../../ui";
import { formatDay, formatDaysInText } from "../../../../../utils/day-format";
import { displayWidth, truncateToDisplayWidth } from "../../../../../utils/format";
import { feedCardLine, signalCompanyName, type AskFeedCard } from "../../../shared/signals/signal-feed";
import { SignalHeading } from "../../../shared/signals/signal-preview";
import { signalPreviewLine } from "../../../shared/signals/signal-summary";
import { SignalPanel, SignalProof, useSignalPage } from "../../../shared/signals/signal-research";
import { SignalGroups } from "./signal-list";

function SignalRow({ card, width, onPress }: { card: AskFeedCard; width: number; onPress: () => void }) {
  const colors = useThemeColors();
  const native = useUiCapabilities().nativePaneChrome;
  const line = feedCardLine(card);
  const family = card.research?.family;
  const label = [family, formatDay(card.day), line].filter(Boolean).join(" · ");
  const short = signalPreviewLine(card);
  const day = formatDay(card.day, "no-year");
  const prefix = family ? family + " · " + day : day;
  return <Button height={native ? "auto" : undefined} label={label} title={label} variant="plain" compact flush stopPropagation onPress={onPress}>
    {native ? <Box flexDirection="column" data-gloom-role="signal-option" style={{
      width: "100%", minWidth: 0, textAlign: "left", borderTop: "1px solid var(--gloom-hairline)",
      paddingBlock: "var(--gloom-space-sm)", gap: "var(--gloom-space-xs)",
    }}>
      <Box flexDirection="row" alignItems="center" justifyContent="space-between">
        <SignalHeading card={card} />
        <Icon name="chevron-right" color={colors.textDim} />
      </Box>
      <Text fg={colors.text} wrapText style={{
        fontFamily: "var(--gloom-font-reading)", lineHeight: 1.4, display: "-webkit-box",
        WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden",
      }}>{short}</Text>
    </Box> : <Box flexDirection="row" gap={1} minWidth={0}>
      <Text fg={colors.textMuted}>{prefix}</Text>
      <Text fg={colors.text}>
        {truncateToDisplayWidth(short, Math.max(10, width - displayWidth(prefix) - 2))}
      </Text>
    </Box>}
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
    { id: "all-signals", label: t("All signals"), onSelect: openAll },
  ] : [], [lead, rest, openAll]);
  if (!lead) return null;
  return <Box flexDirection="column" flexShrink={0} data-gloom-role="overview-signals"
    style={native ? { borderTop: "1px solid var(--gloom-hairline)", gap: "var(--gloom-space-sm)", paddingTop: "var(--gloom-space-md)" } : undefined}>
    <SignalPanel key={lead.id} surface="ticker" card={lead} width={width} openAll={openAll} />
    {rest.length > 0 && <Box flexDirection="column" flexShrink={0} style={native ? {
      display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 37ch), 1fr))",
      columnGap: "var(--gloom-space-lg)", marginTop: "var(--gloom-space-sm)", alignItems: "start",
    } : undefined}>
      {rest.map((card) => <SignalRow key={card.id} card={card} width={width} onPress={() => setPicked(card.id)} />)}
    </Box>}
  </Box>;
}

export function SignalList({ cards, request, width, focused, onClose }: {
  cards: AskFeedCard[]; request: string; width: number; focused: boolean; onClose: () => void;
}) {
  const colors = useThemeColors();
  const history = useSignalPage(request, "history");
  const [picked, setPicked] = useState("");
  const all = [...cards, ...history.cards];
  const selected = all.find((card) => card.id === picked);
  const back = () => selected ? setPicked("") : onClose();
  usePaneMenuItems("overview:signal-list", () => selected ? [] : all.map((card) => ({
    id: card.id, label: card.day + " · " + feedCardLine(card), onSelect: () => setPicked(card.id),
  })), [all, selected]);
  // One Back handler owns both levels. Nested stacks would both handle Escape.
  const about = selected?.about;
  const alternate = about && (signalCompanyName(about) === about.name ? about.nameEn : about.name);
  return <PageStackView focused={focused} detailOpen onBack={back} rootContent={null}
    detailTitle={selected?.research?.family ?? t("All signals")}
    detailContent={!selected ? <DetailScrollBody key="list" resetScrollKey={request}>
      <SignalGroups cards={cards} width={width} pick={setPicked} />
      {history.cards.length > 0 && <>
        <SectionHeading title={t("Earlier signals")} />
        <SignalGroups cards={history.cards} width={width} pick={setPicked} historical />
      </>}
      {history.pending && <Text fg={colors.textMuted}>{t("Checking earlier signals…")}</Text>}
      {history.more && <Button variant="plain" label={t("Load earlier signals")} onPress={history.more} />}
    </DetailScrollBody> : <DetailScrollBody key={picked} resetScrollKey={picked}>
      {about && <Text fg={colors.textDim} wrapText>
        {[about.symbol, about.exchange, alternate].filter(Boolean).join(" · ")}
      </Text>}
      {history.cards.includes(selected) ? <Box flexDirection="column">
        <Text wrapText fg={colors.textMuted}>{formatDay(selected.day)} · {t("Historical")}</Text>
        <Text wrapText fg={colors.textBright}>{feedCardLine(selected)}</Text>
        <SignalProof rows={selected.research!.evidence} width={width} />
        <Text wrapText fg={colors.textDim}>{selected.research!.source} · {formatDay(selected.research!.observed)}</Text>
        <Text wrapText fg={colors.textDim}>{formatDaysInText(selected.research!.note ?? "")}</Text>
      </Box> : <SignalPanel detail key={picked} surface="ticker" card={selected} width={width} />}
    </DetailScrollBody>} />;
}
