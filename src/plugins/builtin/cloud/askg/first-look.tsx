import { Button, Icon, IconButton } from "../../../../components";
import { CompanyLogoMark } from "../../../../components/company-logo";
import { NATIVE_CLIP_STYLE } from "../../../../components/ui/clip-style";
import { resolveAssetDisplayKind } from "../../../../market-data/market/format";
import { formatDay } from "../../../../utils/day-format";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Span, Text, TextAttributes } from "../../../../ui";
import { ASK_CARD_STYLE, ASK_DATA_FACE, ASK_LABEL_STYLE } from "./full-view-layout";
import { SignalPanel } from "../../shared/signals/signal-research";
import type { ASKGSignal, AskListing, AskTie } from "./signals";
import type { AskStarter } from "./starters";

/**
 * What the Ask tab's first look offers under its field: the person's names
 * to ask about, what is happening in them today and then in the market
 * (signals.ts), and questions to start from, each with the figure behind it
 * (starters.ts). Each is one press away from an answer, and a card says only
 * what its own line does not: no label repeats it.
 * A profile that holds nothing is told what its positions would add, with
 * the ways to bring them in. The head of the signals opens what Ask sends
 * (data-explained.tsx), which is also where the data signals are turned off.
 * Desktop only, laid out in CSS from the tokens.
 */

const GRID_STYLE = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "var(--gloom-space-sm)" } as const;
const CARD_STYLE = { ...ASK_CARD_STYLE, padding: "var(--gloom-space-md)", gap: "var(--gloom-space-xs)", cursor: "pointer", minWidth: 0 } as const;
const CARD_HOVER = "color-mix(in srgb, var(--gloom-surface-raised) 92%, var(--gloom-text-bright))";
const NAME_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 1 auto", fontSize: "var(--gloom-type-body)" } as const;
/**
 * What was found, in the tab's reading face: two lines at most. The rest of
 * a longer line is cut with an ellipsis, and the card's hover text says it whole.
 */
const LINE_STYLE = {
  display: "-webkit-box",
  WebkitBoxOrient: "vertical",
  WebkitLineClamp: 2,
  overflow: "hidden",
  lineHeight: 1.5,
  minWidth: 0,
} as const;
/** The arrow of a finding, in the line it qualifies: which way the finding points, not the price. */
const ARROW_STYLE = { ...ASK_DATA_FACE, display: "inline", whiteSpace: "pre" } as const;
/** The price move beside the name: whose it is gives way before the name does when the row is short. */
const MOVE_STYLE = { gap: "var(--gloom-space-xs)", minWidth: 0, flex: "0 4 auto" } as const;
const MOVE_WHOSE_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 1 auto", minWidth: "4ch" } as const;
const MOVE_FIGURE_STYLE = { ...ASK_DATA_FACE, flexShrink: 0 } as const;
const STARTER_STYLE = { ...CARD_STYLE, gap: "var(--gloom-space-sm)" } as const;
const STARTER_WORDS_STYLE = { flex: "1 1 auto", minWidth: 0, gap: "var(--gloom-space-xs)" } as const;
const STARTER_TITLE_STYLE = { display: "block", fontSize: "var(--gloom-type-body)", lineHeight: 1.45 } as const;
/** The figure behind a question, on a line of its own under it, as a signal's line is under its name. */
const FIGURE_STYLE = { gap: "var(--gloom-space-sm)", minWidth: 0 } as const;
const FIGURE_LABEL_STYLE = { ...NATIVE_CLIP_STYLE, ...ASK_DATA_FACE, flex: "0 1 auto" } as const;
const GROUPS_STYLE = { gap: "var(--gloom-space-lg)" } as const;
/** Why a name that is not held is read, beside it: the card would otherwise look like a guess. */
const TIE_WORDS: Partial<Record<AskTie, string>> = { asked: "You asked", watched: "Watching", recent: "Viewed" };
const CHIP_STYLE = {
  ...ASK_CARD_STYLE,
  padding: "var(--gloom-space-xs) var(--gloom-space-sm)",
  gap: "var(--gloom-space-xs)",
  cursor: "pointer",
  maxWidth: "100%",
} as const;
const CHIPS_STYLE = { gap: "var(--gloom-space-xs)" } as const;
const HEAD_STYLE = { gap: "var(--gloom-space-sm)", paddingBottom: "var(--gloom-space-sm)" } as const;
const DOT_STYLE = { width: "6px", height: "6px", borderRadius: "var(--gloom-radius-full)", background: "var(--gloom-positive)", flexShrink: 0 } as const;

const PLAN_NAMES = { plus: "Plus", pro: "Pro" } as const;
const LOCK_STYLE = { gap: "var(--gloom-space-xs)" } as const;
/** A card across the column that is read, not pressed: its buttons are. */
const POSITIONS_STYLE = { ...ASK_CARD_STYLE, padding: "var(--gloom-space-md)", gap: "var(--gloom-space-sm)", minWidth: 0 } as const;
const POSITIONS_WORDS_STYLE = { gap: "var(--gloom-space-xs)", minWidth: 0 } as const;
const POSITIONS_LINE_STYLE = { display: "block" } as const;

/** The Gloom Cloud plugin's setting that hides the card about positions. */
export const ASK_POSITIONS_CARD_SETTING = "askPositionsCard";

/** What bringing positions in offers; null where a way is not on offer. */
export interface AskPositionsOffer {
  /** Adds a broker account. Null where the app has no Brokers pane. */
  onConnect: (() => void) | null;
  /** Imports a broker's positions export. */
  onImport: () => void;
  /** The person does not want the card. */
  onHide: () => void;
}

function PositionsCard({ offer }: { offer: AskPositionsOffer }) {
  const colors = useThemeColors();
  return (
    <Box flexDirection="row" alignItems="center" data-gloom-role="askg-positions" style={POSITIONS_STYLE}>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} style={POSITIONS_WORDS_STYLE}>
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} selectable={false} style={NAME_STYLE}>Connect your positions</Text>
        <Text fg={colors.textDim} wrapText selectable={false} style={POSITIONS_LINE_STYLE}>
          Signals then lead with what you hold, and answers can read your portfolio.
        </Text>
      </Box>
      {offer.onConnect ? <Button label="Connect a broker" variant="primary" onPress={offer.onConnect} /> : null}
      <Button label="Import CSV" variant={offer.onConnect ? "secondary" : "primary"} onPress={offer.onImport} />
      <IconButton icon="close" label="Hide" color={colors.textMuted} onPress={offer.onHide} />
    </Box>
  );
}

function ListingMark({ listing, small }: { listing: AskListing; small?: boolean }) {
  const { symbol, exchange, assetCategory, name } = listing;
  const kind = resolveAssetDisplayKind({ assetCategory });
  const market = kind === "contract" || kind === "cash" || symbol.endsWith("=F");
  const side = small ? "var(--gloom-space-lg)" : "var(--gloom-space-xl)";
  return <Box flexShrink={0} alignItems="center" justifyContent="center"
    style={{ width: side, height: side, borderRadius: "var(--gloom-radius-md)", background: "var(--gloom-hover-fill)" }}>
    {market ? <Icon name="chart" size={small ? 12 : 16} color="var(--gloom-text-bright)" />
      : <CompanyLogoMark symbol={symbol} exchange={exchange} assetCategory={assetCategory} name={name} size="lead" />}
  </Box>;
}

function SignalCard({ signal, onAsk, onUnlock, exhausted }: {
  exhausted: boolean;
  signal: ASKGSignal;
  onAsk: (question: string) => void;
  onUnlock: (plan: "plus" | "pro") => void;
}) {
  const colors = useThemeColors();
  if (signal.card?.research) return (
    <Box flexDirection="column" data-gloom-role="askg-signal" style={{ ...CARD_STYLE, cursor: "auto", gap: "var(--gloom-space-sm)" }}>
      <Box flexDirection="row" alignItems="center" gap={1}>
        <ListingMark listing={signal} />
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} style={NAME_STYLE}>{signal.name ?? signal.symbol}</Text>
        {signal.name && <Text fg={colors.textMuted} style={ASK_DATA_FACE}>{signal.symbol}</Text>}
        <Box flexGrow={1} />
        {TIE_WORDS[signal.tie] && <Text fg={colors.textDim} style={ASK_LABEL_STYLE}>{TIE_WORDS[signal.tie]}</Text>}
        <Text fg={colors.textMuted} style={ASK_DATA_FACE} title={formatDay(signal.card.day)}>{formatDay(signal.card.day, "no-year")}</Text>
      </Box>
      <SignalPanel card={signal.card} surface="ask" width={42} onAsk={onAsk} exhausted={exhausted} />
    </Box>
  );
  const locked = signal.locked;
  const move = signal.move;
  return (
    <Box
      flexDirection="column"
      data-gloom-role="askg-signal"
      data-gloom-interactive="true"
      // A locked card says what was found without its figures, and offers the plan that shows them.
      {...(locked ? { "data-gloom-ui": "pro-lock", "data-gloom-lock-plan": locked } : {})}
      aria-label={locked ? `See the figures with ${PLAN_NAMES[locked]}` : signal.question}
      hoverBackgroundColor={CARD_HOVER}
      style={CARD_STYLE}
      onMouseDown={() => (locked ? onUnlock(locked) : onAsk(signal.question))}
    >
      <Box flexDirection="row" alignItems="center" gap={1}>
        <ListingMark listing={signal} />
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} selectable={false} style={NAME_STYLE}>{signal.name ?? signal.symbol}</Text>
        {signal.name ? <Text fg={colors.textMuted} selectable={false} style={ASK_DATA_FACE}>{signal.symbol}</Text> : null}
        <Box flexGrow={1} />
        {TIE_WORDS[signal.tie] ? <Text fg={colors.textMuted} selectable={false} style={ASK_LABEL_STYLE}>{TIE_WORDS[signal.tie]}</Text> : null}
        {locked ? (
          <Box flexDirection="row" alignItems="center" flexShrink={0} style={LOCK_STYLE}>
            <Icon name="lock" size={11} color="var(--gloom-locked)" />
            <Text fg="var(--gloom-locked)" selectable={false} style={ASK_DATA_FACE}>{PLAN_NAMES[locked]}</Text>
          </Box>
        ) : move ? (
          // The stock beside what was found about it: the price over the stretch the finding is set against.
          <Box flexDirection="row" alignItems="center" data-gloom-role="askg-signal-move" style={MOVE_STYLE}>
            {move.whose ? <Text fg={colors.textMuted} selectable={false} style={MOVE_WHOSE_STYLE}>{move.whose}</Text> : null}
            <Text
              fg={move.direction === "up" ? colors.positive : move.direction === "down" ? colors.negative : colors.textDim}
              attributes={TextAttributes.BOLD}
              selectable={false}
              style={MOVE_FIGURE_STYLE}
            >
              {move.text}
            </Text>
            <Text fg={colors.textMuted} selectable={false} style={MOVE_FIGURE_STYLE}>{move.over}</Text>
          </Box>
        ) : null}
      </Box>
      <Text fg={colors.text} wrapText selectable={false} style={LINE_STYLE} title={signal.line}>
        {locked || signal.direction === "flat" ? null : (
          <Span fg={signal.direction === "up" ? colors.positive : colors.negative} attributes={TextAttributes.BOLD} style={ARROW_STYLE}>
            {signal.direction === "up" ? "↗ " : "↘ "}
          </Span>
        )}
        {signal.line}
      </Text>
    </Box>
  );
}

function StarterCard({ starter, active, onAsk }: { starter: AskStarter; active: boolean; onAsk: (question: string) => void }) {
  const colors = useThemeColors();
  const { question, figure } = starter;
  return (
    <Box
      flexDirection="row"
      alignItems="center"
      data-gloom-role="askg-starter"
      data-gloom-interactive="true"
      data-active={active ? "true" : undefined}
      hoverBackgroundColor={CARD_HOVER}
      style={{ ...STARTER_STYLE, ...(active ? { boxShadow: "inset 0 0 0 1px var(--gloom-accent)" } : {}) }}
      onMouseDown={() => onAsk(question)}
    >
      <Box flexDirection="column" style={STARTER_WORDS_STYLE}>
        <Text fg={colors.textBright} wrapText selectable={false} style={STARTER_TITLE_STYLE}>{question}</Text>
        {figure ? (
          <Box flexDirection="row" alignItems="center" data-gloom-role="askg-starter-figure" style={FIGURE_STYLE}>
            {figure.label ? <Text fg={colors.textDim} selectable={false} style={FIGURE_LABEL_STYLE}>{figure.label}</Text> : null}
            <Text
              fg={figure.direction === "up" ? colors.positive : figure.direction === "down" ? colors.negative : colors.textDim}
              attributes={TextAttributes.BOLD}
              selectable={false}
              style={ASK_DATA_FACE}
            >
              {figure.text}
            </Text>
          </Box>
        ) : null}
      </Box>
      <Icon name="chevron-right" color={colors.textMuted} size={12} />
    </Box>
  );
}

/** One group of signal cards under its head; the first group on the page carries the live dot and what Ask sends. */
function SignalGroup({ label, lead, signals, onAsk, onUnlock, onExplain, exhausted }: {
  label: string;
  exhausted: boolean;
  lead: boolean;
  signals: readonly ASKGSignal[];
  onAsk: (question: string) => void;
  onUnlock: (plan: "plus" | "pro") => void;
  onExplain: () => void;
}) {
  const colors = useThemeColors();
  return (
    <Box flexDirection="column" flexShrink={0} data-gloom-role="askg-signal-group">
      <Box flexDirection="row" alignItems="center" style={HEAD_STYLE}>
        {lead ? <Box style={DOT_STYLE} /> : null}
        <Text fg={colors.textDim} selectable={false} style={ASK_LABEL_STYLE}>{label}</Text>
        {lead ? <IconButton icon="info" label="What Ask sends" hasPopup="dialog" color={colors.textMuted} onPress={onExplain} /> : null}
      </Box>
      <Box style={{ ...GRID_STYLE, gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 46ch), 1fr))", alignItems: "start" }}>
        {signals.map((signal) => <SignalCard exhausted={exhausted} key={signal.id} signal={signal} onAsk={onAsk} onUnlock={onUnlock} />)}
      </Box>
    </Box>
  );
}

export function AskFirstLook({
  names,
  signals,
  starters,
  activeStarter,
  exhausted = false,
  onAsk,
  onAskAbout,
  onUnlock,
  positions,
  onExplain,
}: {
  /** The person's names, to ask about with one press. */
  names: readonly AskListing[];
  /** What is happening, the person's own names before the market's. */
  signals: readonly ASKGSignal[];
  /** Questions to start from. */
  starters: readonly AskStarter[];
  /** The starter the keyboard is on, or null. */
  activeStarter: number | null;
  exhausted?: boolean;
  onAsk: (question: string) => void;
  /** A name was pressed: its symbol. */
  onAskAbout: (symbol: string) => void;
  /** A card whose figures need a plan was pressed. */
  onUnlock: (plan: "plus" | "pro") => void;
  /** The profile holds nothing: what its positions would add, and the ways to bring them in. Null once it holds something or the card was hidden. */
  positions: AskPositionsOffer | null;
  /** Opens what Ask sends, where the data signals are also turned off and on. */
  onExplain: () => void;
}) {
  const colors = useThemeColors();
  const own = signals.filter((signal) => signal.tie !== "market");
  const market = signals.filter((signal) => signal.tie === "market");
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
              <ListingMark listing={entry} small />
              {entry.name ? <Text fg={colors.text} selectable={false} style={NAME_STYLE}>{entry.name}</Text> : null}
              <Text fg={entry.name ? colors.textMuted : colors.text} selectable={false} style={ASK_DATA_FACE}>{entry.symbol}</Text>
            </Box>
          ))}
        </Box>
      ) : null}
      {signals.length > 0 || positions ? (
        <Box flexDirection="column" flexShrink={0} data-gloom-role="askg-signals" style={GROUPS_STYLE}>
          {own.length > 0 ? (
            <SignalGroup exhausted={exhausted} label="In your names" lead signals={own} onAsk={onAsk} onUnlock={onUnlock} onExplain={onExplain} />
          ) : null}
          {market.length > 0 ? (
            <SignalGroup exhausted={exhausted} label="In the market" lead={own.length === 0} signals={market} onAsk={onAsk} onUnlock={onUnlock} onExplain={onExplain} />
          ) : null}
          {positions ? <PositionsCard offer={positions} /> : null}
        </Box>
      ) : null}
      {starters.length > 0 ? (
        <Box flexShrink={0} data-gloom-role="askg-starters" style={GRID_STYLE}>
          {starters.map((starter, index) => (
            <StarterCard key={starter.question} starter={starter} active={activeStarter === index} onAsk={onAsk} />
          ))}
        </Box>
      ) : null}
    </>
  );
}
