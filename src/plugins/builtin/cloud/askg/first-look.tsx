import type { ReactNode } from "react";
import { Icon } from "../../../../components";
import { CompanyLogoMark } from "../../../../components/company-logo";
import { NATIVE_CLIP_STYLE } from "../../../../components/ui/clip-style";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, TextAttributes } from "../../../../ui";
import { ASK_CARD_STYLE, ASK_DATA_FACE, ASK_LABEL_STYLE } from "./full-view-layout";
import type { ASKGSignal } from "./signals";
import type { ASKGStarter } from "./starters";

/**
 * What the Ask tab's first look offers under its field: the person's names
 * to ask about, what is happening in them today (signals.ts), and questions
 * to start from (starters.ts). Each is one press away from an answer.
 * Desktop only, laid out in CSS from the tokens.
 */

const GRID_STYLE = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "var(--gloom-space-sm)" } as const;
const CARD_STYLE = { ...ASK_CARD_STYLE, padding: "var(--gloom-space-md)", gap: "var(--gloom-space-xs)", cursor: "pointer", minWidth: 0 } as const;
const CARD_HOVER = "color-mix(in srgb, var(--gloom-surface-raised) 92%, var(--gloom-text-bright))";
const CLIP_STYLE = { ...NATIVE_CLIP_STYLE, flex: "1 1 auto" } as const;
const NAME_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 1 auto", fontSize: "var(--gloom-type-body)" } as const;
const LINE_STYLE = { ...ASK_DATA_FACE, display: "block" } as const;
const STARTER_TITLE_STYLE = { display: "block", fontSize: "var(--gloom-type-body)", lineHeight: 1.4 } as const;
const CHIP_STYLE = {
  ...ASK_CARD_STYLE,
  padding: "var(--gloom-space-xs) var(--gloom-space-sm)",
  gap: "var(--gloom-space-xs)",
  cursor: "pointer",
  maxWidth: "100%",
} as const;
const CHIPS_STYLE = { gap: "var(--gloom-space-xs)" } as const;
const BADGE_STYLE = {
  ...ASK_LABEL_STYLE,
  boxShadow: "inset 0 0 0 1px color-mix(in srgb, var(--gloom-positive) 55%, transparent)",
  borderRadius: "var(--gloom-radius-sm)",
  padding: "0 var(--gloom-space-xs)",
} as const;
const HEAD_STYLE = { gap: "var(--gloom-space-sm)", paddingBottom: "var(--gloom-space-sm)" } as const;
const DOT_STYLE = { width: "6px", height: "6px", borderRadius: "var(--gloom-radius-full)", background: "var(--gloom-positive)", flexShrink: 0 } as const;

function Section({ label, hint, role, children }: { label: string; hint?: string; role: string; children: ReactNode }) {
  const colors = useThemeColors();
  return (
    <Box flexDirection="column" flexShrink={0} data-gloom-role={role}>
      <Box flexDirection="row" alignItems="center" style={HEAD_STYLE}>
        <Box style={DOT_STYLE} />
        <Text fg={colors.textDim} selectable={false} style={ASK_LABEL_STYLE}>{label}</Text>
        <Box flexGrow={1} />
        {hint ? <Text fg={colors.textMuted} selectable={false} style={ASK_LABEL_STYLE}>{hint}</Text> : null}
      </Box>
      {children}
    </Box>
  );
}

function SignalCard({ signal, onAsk }: { signal: ASKGSignal; onAsk: (question: string) => void }) {
  const colors = useThemeColors();
  const tone = signal.direction === "up" ? colors.positive : signal.direction === "down" ? colors.negative : colors.textDim;
  return (
    <Box
      flexDirection="column"
      data-gloom-role="askg-signal"
      data-gloom-interactive="true"
      aria-label={signal.question}
      hoverBackgroundColor={CARD_HOVER}
      style={CARD_STYLE}
      onMouseDown={() => onAsk(signal.question)}
    >
      <Box flexDirection="row" alignItems="center" gap={1}>
        <Text fg={colors.positive} selectable={false} style={ASK_LABEL_STYLE}>{signal.label}</Text>
        <Text fg={colors.positive} selectable={false} style={BADGE_STYLE}>{signal.place}</Text>
        <Box flexGrow={1} />
        <Text fg={tone} attributes={TextAttributes.BOLD} selectable={false} style={ASK_DATA_FACE}>
          {signal.direction === "up" ? "↗" : signal.direction === "down" ? "↘" : "→"}
        </Text>
      </Box>
      <Box flexDirection="row" alignItems="center" gap={1}>
        <CompanyLogoMark symbol={signal.symbol} name={signal.name ?? signal.symbol} />
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} selectable={false} style={NAME_STYLE}>{signal.name ?? signal.symbol}</Text>
        {signal.name ? <Text fg={colors.textMuted} selectable={false} style={ASK_DATA_FACE}>{signal.symbol}</Text> : null}
      </Box>
      <Text fg={colors.textDim} wrapText selectable={false} style={LINE_STYLE}>{signal.line}</Text>
    </Box>
  );
}

function StarterCard({ starter, active, onAsk }: { starter: ASKGStarter; active: boolean; onAsk: (question: string) => void }) {
  const colors = useThemeColors();
  return (
    <Box
      flexDirection="column"
      data-gloom-role="askg-starter"
      data-gloom-interactive="true"
      data-active={active ? "true" : undefined}
      hoverBackgroundColor={CARD_HOVER}
      style={{ ...CARD_STYLE, ...(active ? { boxShadow: "inset 0 0 0 1px var(--gloom-accent)" } : {}) }}
      onMouseDown={() => onAsk(starter.question)}
    >
      <Box flexDirection="row" alignItems="center">
        <Text fg={colors.positive} selectable={false} style={{ ...ASK_LABEL_STYLE, ...CLIP_STYLE }}>{starter.label}</Text>
        <Icon name="chevron-right" color={colors.textMuted} size={12} />
      </Box>
      <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapText selectable={false} style={STARTER_TITLE_STYLE}>{starter.question}</Text>
    </Box>
  );
}

export function AskFirstLook({
  names,
  signals,
  starters,
  activeStarter,
  onAsk,
  onAskAbout,
}: {
  /** The person's names, to ask about with one press. */
  names: ReadonlyArray<{ symbol: string; name: string | null }>;
  signals: readonly ASKGSignal[];
  starters: readonly ASKGStarter[];
  /** The starter the keyboard is on, or null. */
  activeStarter: number | null;
  onAsk: (question: string) => void;
  /** A name was pressed: its symbol. */
  onAskAbout: (symbol: string) => void;
}) {
  const colors = useThemeColors();
  return (
    <>
      {names.length > 0 ? (
        <Box flexDirection="row" flexWrap="wrap" flexShrink={0} data-gloom-role="askg-names" style={CHIPS_STYLE}>
          {names.map((entry) => (
            <Box
              key={entry.symbol}
              flexDirection="row"
              alignItems="center"
              data-gloom-role="askg-name"
              data-gloom-interactive="true"
              aria-label={`Ask about ${entry.symbol}`}
              hoverBackgroundColor={CARD_HOVER}
              style={CHIP_STYLE}
              onMouseDown={() => onAskAbout(entry.symbol)}
            >
              <CompanyLogoMark symbol={entry.symbol} name={entry.name ?? entry.symbol} />
              {entry.name ? <Text fg={colors.text} selectable={false} style={NAME_STYLE}>{entry.name}</Text> : null}
              <Text fg={entry.name ? colors.textMuted : colors.text} selectable={false} style={ASK_DATA_FACE}>{entry.symbol}</Text>
            </Box>
          ))}
        </Box>
      ) : null}
      {signals.length > 0 ? (
        <Section label="Signals in your names" hint="Press one to ask about it" role="askg-signals">
          <Box style={GRID_STYLE}>
            {signals.map((signal) => <SignalCard key={signal.id} signal={signal} onAsk={onAsk} />)}
          </Box>
        </Section>
      ) : null}
      {starters.length > 0 ? (
        <Section label="Start from" role="askg-starters">
          <Box style={GRID_STYLE}>
            {starters.map((starter, index) => (
              <StarterCard key={starter.question} starter={starter} active={activeStarter === index} onAsk={onAsk} />
            ))}
          </Box>
        </Section>
      ) : null}
    </>
  );
}
