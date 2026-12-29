import { NATIVE_CLIP_STYLE } from "../../../../components/ui/clip-style";
import { Icon, type IconName, RatioBar } from "../../../../components";
import { currentThemeColorSet, SERIES_COLORS } from "../../../../theme/colors";
import { useThemeColors } from "../../../../theme/theme-context";
import { useAppLanguage } from "../../../../i18n/react";
import { Box, Span, Text, TextAttributes } from "../../../../ui";
import { formatDay } from "../../../../utils/day-format";
import { feedCardLine, type AskFeedCard } from "./signal-feed";
import { signalGraphic } from "./signal-graphic";
import { signalSummary } from "./signal-summary";

const inks = currentThemeColorSet({
  insider: SERIES_COLORS[4], monthly: SERIES_COLORS[2], jobs: SERIES_COLORS[0], kpis: SERIES_COLORS[1], positioning: SERIES_COLORS[2],
  guidance: SERIES_COLORS[3], series: SERIES_COLORS[5], calls: SERIES_COLORS[7], social: SERIES_COLORS[6], cds: SERIES_COLORS[9],
});
const face = { fontFamily: "var(--gloom-font-reading)" } as const;
const mono = { fontFamily: "var(--gloom-font-mono)" } as const;
const reading = { ...face, fontSize: "var(--gloom-type-body)", lineHeight: 1.35 } as const;
const figure = { ...mono, fontSize: "var(--gloom-type-title)", lineHeight: 1.25, letterSpacing: "-0.04em" } as const;
const clamp = { ...reading, display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 3, overflow: "hidden" } as const;
const stack = { gap: "var(--gloom-space-xs)", minWidth: 0 } as const;
type Graphic = NonNullable<ReturnType<typeof signalGraphic>>;

const symbols = new Map<string, IconName>([
  ["calls", "quote"], ["jobs", "user"], ["hiring", "user"], ["insider", "user"],
  ["guidance", "marker"], ["social", "bell"], ["kpis", "chart"], ["series", "chart"], ["cds", "chart"],
]);

function signalInk(kind: string, fallback: string) {
  return Object.hasOwn(inks, kind) ? inks[kind as keyof typeof inks] : fallback;
}

/** Keep each topic attached to its own date when switching the lead. */
export function SignalHeading({ card, year, call }: { card: AskFeedCard; year?: boolean; call?: string }) {
  const colors = useThemeColors();
  const kind = card.research?.action?.kind ?? "";
  const ink = signalInk(kind, colors.text);
  return <Box flexDirection="row" alignItems="center" minWidth={0} style={{ gap: "var(--gloom-space-sm)" }}>
    <Icon name={symbols.get(kind) ?? "overview"} color={ink} size={14} />
    <Text fg={ink} attributes={TextAttributes.BOLD} wrapText={!!call}
      style={call ? { ...face, minWidth: 0, textAlign: "left" } : { ...face, ...NATIVE_CLIP_STYLE }}>{call ?? card.research?.family}</Text>
    {!call && <Text fg={colors.textMuted} style={{ ...mono, flexShrink: 0 }}>{formatDay(card.day, year ? "full" : "no-year")}</Text>}
  </Box>;
}

function Comparison({ chart, ink, width }: { chart: Extract<Graphic, { kind: "bars" }>; ink: string; width: number }) {
  const colors = useThemeColors();
  return <Box data-gloom-role="signal-bars" style={{
    display: "grid", gridTemplateColumns: "auto auto auto", alignItems: "center",
    columnGap: "var(--gloom-space-sm)", rowGap: "var(--gloom-space-xs)",
  }}>
    {[chart.prior, chart.latest].map((point, index) => {
      const current = index === 1;
      return <Box key={point.label} style={{ display: "contents" }}>
        <Text fg={colors.textDim} style={face}>{point.label}</Text>
        <RatioBar ratio={point.ratio} color={current ? ink : colors.textMuted} width={Math.max(4, Math.min(42, Math.floor(width * 0.30)))} thickness={8} track />
        <Text fg={current ? colors.textBright : colors.text} attributes={current ? TextAttributes.BOLD : undefined}
          style={{ ...mono, textAlign: "right" }}>{point.value}</Text>
      </Box>;
    })}
  </Box>;
}

function ForecastRevision({ chart }: { chart: Extract<Graphic, { kind: "revision" }> }) {
  const colors = useThemeColors();
  const crosses = chart.zero > 0 && chart.zero < 1;
  return <Box flexDirection="column" data-gloom-role="signal-revision" style={stack}>
    <Text fg={colors.textBright} wrapText style={reading}>{chart.title}</Text>
    <Box style={{
      display: "grid", gridTemplateColumns: "auto minmax(0, 1fr) auto", alignItems: "center",
      columnGap: "var(--gloom-space-md)", rowGap: "var(--gloom-space-xs)",
    }}>
      {chart.rows.map(({ label, value, ratio }, index) => {
        const current = index === 1;
        const ink = crosses ? (ratio < 0 ? colors.marketDown : colors.marketUp) : (current ? inks.guidance : colors.textMuted);
        return <Box key={label} style={{ display: "contents" }}>
          <Text fg={current ? colors.text : colors.textDim} style={face}>{label}</Text>
          <Box style={{ gridColumn: 2, gridRow: index + 1, position: "relative", height: "var(--gloom-space-sm)" }}>
            <Box style={{
              position: "absolute", left: (chart.zero + Math.min(0, ratio)) * 100 + "%",
              width: Math.abs(ratio) * 100 + "%", height: "100%", borderRadius: "var(--gloom-radius-sm)",
              background: ink,
            }} />
          </Box>
          <Text fg={current ? colors.textBright : colors.text} attributes={current ? TextAttributes.BOLD : undefined}
            style={{ ...mono, textAlign: "right", whiteSpace: "nowrap" }}>{value}</Text>
        </Box>;
      })}
      <Box style={{ gridArea: "1 / 2 / 3 / 3", alignSelf: "stretch", position: "relative" }}>
        <Box style={{ position: "absolute", left: chart.zero * 100 + "%", height: "100%", borderLeft: "1px solid " + colors.textMuted }} />
      </Box>
    </Box>
  </Box>;
}

function SplitChange({ chart, ink, width }: { chart: Extract<Graphic, { kind: "split" }>; ink: string; width: number }) {
  const colors = useThemeColors();
  const half = Math.max(3, Math.min(20, Math.floor(width / 6)));
  return <Box flexDirection="column" style={stack}>
    <Text fg={colors.textBright} style={reading}>Job openings · {chart.days} days</Text>
    {chart.rows.map(row => <Box key={row.label} flexDirection="row" alignItems="center" style={{ gap: "var(--gloom-space-sm)" }}>
      <Text fg={colors.text} style={{ ...NATIVE_CLIP_STYLE, ...face, flex: 1 }}>{row.label}</Text>
      <Text fg={colors.textBright} style={mono}>{row.value}</Text>
      <Box flexDirection="row">
        <RatioBar ratio={-row.ratio} color={colors.textMuted} width={half} align="end" />
        <Box style={{ borderLeft: "1px solid var(--gloom-control-border)" }} />
        <RatioBar ratio={row.ratio} color={ink} width={half} />
      </Box>
    </Box>)}
  </Box>;
}

function Guidance({ chart, ink }: { chart: Extract<Graphic, { kind: "target" }>; ink: string }) {
  const colors = useThemeColors();
  const ranged = chart.low !== chart.high;
  return <Box flexDirection="column" data-gloom-role="signal-target" style={{ ...stack, width: "52%", minWidth: "21ch" }}>
    <Box style={{ position: "relative", height: "var(--gloom-space-lg)" }} justifyContent="center">
      <Box style={{ height: "var(--gloom-space-xs)", borderRadius: "var(--gloom-radius-full)", background: "var(--gloom-hairline)" }} />
      <Box style={{ position: "absolute", left: Math.min(chart.actual, chart.edge) * 100 + "%",
        width: Math.abs(chart.actual - chart.edge) * 100 + "%", height: "var(--gloom-space-xs)", background: ink }} />
      <Box style={{ position: "absolute", left: chart.low * 100 + "%", width: ranged ? (chart.high - chart.low) * 100 + "%" : "var(--gloom-space-xs)",
        height: "var(--gloom-space-md)", background: colors.textMuted, borderRadius: "var(--gloom-radius-sm)" }} />
      <Box style={{ position: "absolute", left: chart.actual * 100 + "%", transform: "translateX(-50%)", width: "var(--gloom-space-md)",
        height: "var(--gloom-space-md)", background: ink, borderRadius: "var(--gloom-radius-full)" }} />
    </Box>
    <Box flexDirection="row" justifyContent="space-between" style={{ flexDirection: chart.actual > chart.high ? "row" : "row-reverse", gap: "var(--gloom-space-sm)" }}>
      <Text fg={colors.text} wrapText style={face}>Guide {chart.guide}</Text>
      <Text fg={ink} style={face}>Actual</Text>
    </Box>
  </Box>;
}

function CallExcerpt({ quote, topic, ink, featured }: { quote: string; topic: string; ink: string; featured?: boolean }) {
  const colors = useThemeColors();
  // Mark both sides of a comparison using only the speaker's words.
  const parts = quote.split(/((?:[$€£¥]\d+(?:[,.]\d+)*(?: (?:trillion|billion|million))?|\b\d+(?:[,.]\d+)*(?: (?:trillion|billion|million)|%)))/i);
  return <Box flexDirection="column" style={featured ? stack : { ...stack, borderLeft: "solid var(--gloom-space-xs) " + ink, paddingLeft: "var(--gloom-space-md)" }}>
    <Text fg={colors.textBright} wrapText style={clamp}>
      {parts.map((part, i) => i % 2 && i <= 3 ? <Span key={i} fg={ink} attributes={TextAttributes.BOLD} style={{ display: "inline" }}>{part}</Span> : part)}
    </Text>
    {!featured && <Text fg={colors.text} style={face}>{topic}</Text>}
  </Box>;
}

export function SignalPreview({ card, width, compact, featured }: { card: AskFeedCard; width: number; compact?: boolean; featured?: boolean }) {
  const colors = useThemeColors();
  const language = useAppLanguage();
  const summary = signalSummary(card, language);
  const kind = card.research?.action?.kind ?? "";
  const ink = signalInk(kind, colors.textBright);
  const chart = signalGraphic(card, summary, language);
  const record = chart?.kind === "record";
  const bars = chart?.kind === "bars";
  return <Box flexDirection="column" justifyContent="center" style={{
    width: "100%", minWidth: 0, textAlign: "left", gap: compact ? "var(--gloom-space-xs)" : "var(--gloom-space-sm)", minHeight: compact ? undefined : "calc(var(--gloom-type-body) * 5.3)",
  }}>
    {chart?.kind === "revision" ? <ForecastRevision chart={chart} />
      : chart?.kind === "split" ? <SplitChange chart={chart} ink={ink} width={width} />
      : !summary ? <Text wrapText fg={colors.textBright} style={clamp}>{feedCardLine(card)}</Text>
      : "quote" in summary ? <CallExcerpt {...summary} ink={ink} featured={featured} />
      : <>
        <Text fg={colors.textBright} wrapText style={reading}>{record ? summary.topic.split(" · ")[0] + " · " + chart.side : summary.topic}</Text>
        <Box flexDirection="row" flexWrap="wrap" alignItems="center" justifyContent="space-between"
          style={{ gap: "var(--gloom-space-sm)", maxWidth: "100%" }}>
          <Box flexDirection="column" style={stack}>
            <Text fg={ink} attributes={TextAttributes.BOLD} style={figure}>{bars ? chart.figure : summary.figure}</Text>
            <Text fg={colors.text} wrapText style={face}>{bars ? chart.caption
              : chart?.kind === "target" ? (chart.actual > chart.high ? "above guidance" : "below guidance") : summary.comparison}</Text>
          </Box>
          {bars && <Comparison chart={chart} ink={ink} width={width} />}
          {chart?.kind === "target" && <Guidance chart={chart} ink={ink} />}
          {record && <Box flexDirection="row" alignItems="center" style={{
            gap: "var(--gloom-space-sm)", padding: "var(--gloom-space-sm) var(--gloom-space-md)",
            background: `color-mix(in srgb, ${ink} 10%, transparent)`, borderRadius: "var(--gloom-radius-md)",
          }}>
            <Icon name="marker" size={16} color={ink} />
            <Text fg={ink} attributes={TextAttributes.BOLD} style={mono}>{chart.period} {chart.extreme}</Text>
          </Box>}
        </Box>
      </>}
  </Box>;
}
