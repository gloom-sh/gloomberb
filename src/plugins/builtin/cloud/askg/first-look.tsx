import { t, tf } from "../../../../i18n";
import { useEffect, useRef } from "react";
import { Button, Icon, IconButton } from "../../../../components";
import { CompanyLogoMark } from "../../../../components/company-logo";
import { NATIVE_CLIP_STYLE } from "../../../../components/ui/clip-style";
import { resolveAssetDisplayKind } from "../../../../market-data/market/format";
import { formatDay } from "../../../../utils/day-format";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, TextAttributes } from "../../../../ui";
import { ASK_CARD_STYLE, ASK_DATA_FACE, ASK_LABEL_STYLE } from "./full-view-layout";
import { SignalPanel } from "../../shared/signals/signal-research";
import type { ASKGSignal, AskListing, AskTie } from "./signals";
import type { AskStarter } from "./starters";

/**
 * What the Ask tab's first look offers under its field: questions to start
 * from, each with the figure behind it (starters.ts), what is happening in
 * the person's names (signals.ts), the names nothing was found in, to open,
 * and then the market. Opening a ticker never spends an Ask turn.
 * A profile that holds nothing is told what its positions would add, with
 * the ways to bring them in. The head of the signals opens what Ask sends
 * (data-explained.tsx), which is also where the data signals are turned off.
 * Desktop only, laid out in CSS from the tokens.
 */

const GRID_STYLE = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "var(--gloom-space-sm)" } as const;
/** The questions take one column where two would cut them. */
const STARTERS_STYLE = { ...GRID_STYLE, gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 40ch), 1fr))", gap: "var(--gloom-space-xs) var(--gloom-space-sm)" } as const;
const CARD_STYLE = { ...ASK_CARD_STYLE, padding: "var(--gloom-space-md)", gap: "var(--gloom-space-xs)", cursor: "pointer", minWidth: 0 } as const;
const CARD_HOVER = "color-mix(in srgb, var(--gloom-surface-raised) 92%, var(--gloom-text-bright))";
const NAME_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 1 auto", fontSize: "var(--gloom-type-body)" } as const;
/**
 * What was found, in the tab's reading face: three lines at most. The rest of
 * a longer line is cut with an ellipsis, and the card's hover text says it whole.
 */
const LINE_STYLE = {
  display: "-webkit-box",
  WebkitBoxOrient: "vertical",
  WebkitLineClamp: 3,
  overflow: "hidden",
  lineHeight: 1.5,
  minWidth: 0,
} as const;
/** The price move beside the name: whose it is gives way before the name does when the row is short. */
const MOVE_STYLE = { gap: "var(--gloom-space-xs)", minWidth: 0, flex: "0 4 auto" } as const;
const MOVE_WHOSE_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 1 auto", minWidth: "4ch" } as const;
const MOVE_FIGURE_STYLE = { ...ASK_DATA_FACE, flexShrink: 0 } as const;
/** A question on one line with its figure at the end: the list is read down, so it takes no more room than its words. */
const STARTER_STYLE = { ...CARD_STYLE, gap: "var(--gloom-space-md)", padding: "var(--gloom-space-sm) var(--gloom-space-md)" } as const;
const STARTER_TITLE_STYLE = { display: "block", flex: "1 1 auto", minWidth: 0, fontSize: "var(--gloom-type-body)", lineHeight: 1.45 } as const;
const FIGURE_STYLE = { gap: "var(--gloom-space-sm)", minWidth: 0, flexShrink: 0, maxWidth: "50%" } as const;
const FIGURE_LABEL_STYLE = { ...NATIVE_CLIP_STYLE, ...ASK_DATA_FACE, flex: "0 1 auto" } as const;
const GROUPS_STYLE = { gap: "var(--gloom-space-lg)" } as const;
/** Why a name that is not held is read, beside it: the card would otherwise look like a guess. */
const TIE_WORDS: Partial<Record<AskTie, string>> = { held: "Portfolio", asked: "You asked", watched: "Watching", recent: "Viewed" };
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
const SIGNAL_STYLE = { ...CARD_STYLE, padding: "var(--gloom-space-sm) var(--gloom-space-md)", cursor: "auto" } as const;
const ROW_STYLE = { gap: "var(--gloom-space-sm)", minWidth: 0 } as const;
const INLINE_STYLE = { gap: "var(--gloom-space-xs)", minWidth: 0 } as const;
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
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} selectable={false} style={NAME_STYLE}>{t("Connect your positions")}</Text>
        <Text fg={colors.textDim} wrapText selectable={false} style={POSITIONS_LINE_STYLE}>
          {t("Signals then lead with what you hold, and answers can read your portfolio.")}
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

interface SignalActions {
  activeSignal: string | null;
  onOpen: (symbol: string, exchange?: string) => void;
  onAsk: (question: string) => void;
  onUnlock: (plan: "plus" | "pro") => void;
  exhausted: boolean;
}

function ListingLink({ listing, onOpen, chip, compact }: {
  listing: AskListing;
  onOpen: SignalActions["onOpen"];
  chip?: boolean;
  compact?: boolean;
}) {
  const colors = useThemeColors();
  const { symbol, exchange, name } = listing;
  const showName = !compact && name && name !== symbol;
  return (
    <Button compact flush variant="plain" stopPropagation height="auto" label={tf("Open {symbol} in Ticker Research", { symbol })}
      title={[tf("Open {label}", { label: name || symbol }), exchange].filter(Boolean).join(" · ")} onPress={() => onOpen(symbol, exchange)}>
      <Box flexDirection="row" alignItems="center" style={chip ? CHIP_STYLE : ROW_STYLE}>
        <ListingMark listing={listing} small={chip} />
        {showName && <Text fg={colors.textBright} attributes={chip ? undefined : TextAttributes.BOLD} style={NAME_STYLE}>{name}</Text>}
        <Text fg={showName ? colors.textDim : colors.textBright} attributes={showName ? undefined : TextAttributes.BOLD}
          style={{ ...ASK_DATA_FACE, flexShrink: 0 }}>{symbol}</Text>
      </Box>
    </Button>
  );
}

function SignalCard({ signal, activeSignal, onOpen, onAsk, onUnlock, exhausted }: SignalActions & { signal: ASKGSignal }) {
  const colors = useThemeColors();
  const active = activeSignal === signal.id;
  const ref = useRef<{ scrollIntoView?(options: { block: "nearest" }): void } | null>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  const { card, locked, move, priceSummary } = signal;
  const tieLabel = TIE_WORDS[signal.tie];
  const changeColor = signal.direction === "up" ? colors.marketUp : signal.direction === "down" ? colors.marketDown : colors.text;
  return (
    <Box ref={ref} flexDirection="column" data-gloom-role="askg-signal" data-active={active ? "true" : undefined}
      style={active ? { ...SIGNAL_STYLE, boxShadow: "inset 0 0 0 1px var(--gloom-accent)" } : SIGNAL_STYLE}>
      <Box flexDirection="row" alignItems="center" style={ROW_STYLE}>
        <Box flexShrink={1} minWidth={0}>
          <ListingLink listing={signal} onOpen={onOpen} />
        </Box>
        <Box flexGrow={1} />
        {tieLabel && <Text fg={colors.textDim} style={ASK_LABEL_STYLE}>{t(tieLabel)}</Text>}
        {card && <Text fg={colors.textMuted} style={ASK_DATA_FACE} title={formatDay(card.day)}>{formatDay(card.day, "no-year")}</Text>}
      </Box>
      {card?.research ? (
        <SignalPanel card={card} surface="ask" width={42} onAsk={onAsk} exhausted={exhausted} keyboardActive={active} />
      ) : <>
        <Box flexDirection="column" flexGrow={1} justifyContent="center" style={INLINE_STYLE}>
          {priceSummary ? <>
            <Text fg={colors.textBright} style={{ fontSize: "var(--gloom-type-body)" }}>{priceSummary.title}</Text>
            <Box flexDirection="row" alignItems="center" flexWrap="wrap" style={ROW_STYLE}>
              <Text fg={colors.textBright} attributes={TextAttributes.BOLD} style={{ ...ASK_DATA_FACE, fontSize: "var(--gloom-type-title)" }}>{priceSummary.figure}</Text>
              <Text fg={changeColor} attributes={TextAttributes.BOLD} style={ASK_DATA_FACE}>{priceSummary.change}</Text>
            </Box>
          </> : <Text fg={colors.textBright} wrapText style={LINE_STYLE} title={signal.line}>{signal.line}</Text>}
          {move && !locked && <Box flexDirection="row" alignItems="center" data-gloom-role="askg-signal-move" style={MOVE_STYLE}>
            {move.whose && <Text fg={colors.textMuted} style={MOVE_WHOSE_STYLE}>{move.whose}</Text>}
            <Text fg={move.direction === "up" ? colors.marketUp : move.direction === "down" ? colors.marketDown : colors.textDim}
              attributes={TextAttributes.BOLD} style={MOVE_FIGURE_STYLE}>{move.text}</Text>
            <Text fg={colors.textMuted} style={MOVE_FIGURE_STYLE}>{move.over}</Text>
          </Box>}
        </Box>
        <Box flexDirection="row" alignItems="center" justifyContent="space-between">
          <Button compact flush variant="plain" stopPropagation label="Open ticker" onPress={() => onOpen(signal.symbol, signal.exchange)}>
            <Box flexDirection="row" alignItems="center" style={INLINE_STYLE}>
              <Icon name="chevron-right" color={colors.textDim} />
              <Text fg={colors.text}>{t("Ticker")}</Text>
            </Box>
          </Button>
          {locked ? <Box data-gloom-ui="pro-lock" data-gloom-lock-plan={locked}>
            <Button compact flush variant="plain" stopPropagation desktopShortcut={active ? "O" : undefined} label={tf("See the figures with {plan}", { plan: PLAN_NAMES[locked] })} onPress={() => onUnlock(locked)}>
              <Box flexDirection="row" alignItems="center" style={INLINE_STYLE}>
                <Icon name="lock" size={11} color="var(--gloom-locked)" />
                <Text fg="var(--gloom-locked)">{PLAN_NAMES[locked]}</Text>
              </Box>
            </Button>
          </Box> : !exhausted && <Button compact flush variant="plain" stopPropagation label={"Ask Gloom · " + signal.question}
            title={signal.question} onPress={() => onAsk(signal.question)}>
            <Box flexDirection="row" alignItems="center" style={INLINE_STYLE}>
              <Icon name="ask" color={colors.textBright} size={14} />
              <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>Ask Gloom</Text>
            </Box>
          </Button>}
        </Box>
      </>}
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
      <Text fg={colors.textBright} wrapText selectable={false} style={STARTER_TITLE_STYLE}>{question}</Text>
      {figure ? (
        <Box flexDirection="row" alignItems="center" data-gloom-role="askg-starter-figure" style={FIGURE_STYLE}>
          {figure.label ? <Text fg={colors.textDim} selectable={false} style={FIGURE_LABEL_STYLE}>{figure.label}</Text> : null}
          <Text
            fg={figure.direction === "up" ? colors.marketUp : figure.direction === "down" ? colors.marketDown : colors.text}
            attributes={TextAttributes.BOLD}
            selectable={false}
            style={{ ...ASK_DATA_FACE, flexShrink: 0 }}
          >
            {figure.text}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}

/** One group of signal cards under its head; the first group on the page carries the live dot and what Ask sends. */
function SignalGroup({ label, lead, signals, onExplain, onBrowse, ...actions }: SignalActions & {
  label: string;
  lead: boolean;
  onBrowse?: () => void;
  signals: readonly ASKGSignal[];
  onExplain: () => void;
}) {
  const colors = useThemeColors();
  return (
    <Box flexDirection="column" flexShrink={0} data-gloom-role="askg-signal-group">
      <Box flexDirection="row" alignItems="center" style={HEAD_STYLE}>
        {lead ? <Box style={DOT_STYLE} /> : null}
        <Text fg={colors.textDim} selectable={false} style={ASK_LABEL_STYLE}>{t(label)}</Text>
        {lead && <IconButton icon="info" label="What Ask sends" hasPopup="dialog" color={colors.textMuted} onPress={onExplain} />}
        {lead && onBrowse && !actions.activeSignal && <>
          <Box flexGrow={1} />
          <Button compact flush variant="plain" stopPropagation label="Browse signals" desktopShortcut="↓" onPress={onBrowse} />
        </>}
      </Box>
      <Box style={{ ...GRID_STYLE, gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 46ch), 1fr))", alignItems: "stretch" }}>
        {signals.map((signal) => <SignalCard key={signal.id} signal={signal} {...actions} />)}
      </Box>
    </Box>
  );
}

export function AskFirstLook({
  names,
  compactNames,
  signals,
  starters,
  activeStarter,
  exhausted = false,
  onAsk,
  onOpen,
  onBrowse,
  activeSignal,
  onUnlock,
  positions,
  onExplain,
}: {
  /** The person's names, to open in Ticker Research; one with a card is left to its card. */
  names: readonly AskListing[];
  compactNames: boolean;
  /** What is happening, the person's own names before the market's. */
  signals: readonly ASKGSignal[];
  /** Questions to start from. */
  starters: readonly AskStarter[];
  /** The starter the keyboard is on, or null. */
  activeStarter: number | null;
  exhausted?: boolean;
  onAsk: (question: string) => void;
  onOpen: SignalActions["onOpen"];
  onBrowse?: () => void;
  activeSignal: string | null;
  /** A card whose figures need a plan was pressed. */
  onUnlock: (plan: "plus" | "pro") => void;
  /** The profile holds nothing: what its positions would add, and the ways to bring them in. Null once it holds something or the card was hidden. */
  positions: AskPositionsOffer | null;
  /** Opens what Ask sends, where the data signals are also turned off and on. */
  onExplain: () => void;
}) {
  const actions = { activeSignal, onOpen, onAsk, onUnlock, exhausted, onBrowse };
  const own = signals.filter((signal) => signal.tie !== "market");
  const market = signals.filter((signal) => signal.tie === "market");
  // A name with a card is opened from its card.
  const carded = new Set(own.map((signal) => signal.symbol.toUpperCase()));
  const quiet = names.filter((entry) => !carded.has(entry.symbol.toUpperCase()));
  return (
    <>
      {starters.length > 0 ? (
        <Box flexShrink={0} data-gloom-role="askg-starters" style={STARTERS_STYLE}>
          {starters.map((starter, index) => (
            <StarterCard key={starter.question} starter={starter} active={activeStarter === index} onAsk={onAsk} />
          ))}
        </Box>
      ) : null}
      {signals.length > 0 || positions || quiet.length > 0 ? (
        <Box flexDirection="column" flexShrink={0} data-gloom-role="askg-signals" style={GROUPS_STYLE}>
          {own.length > 0 ? (
            <SignalGroup {...actions} label="In your names" lead signals={own} onExplain={onExplain} />
          ) : null}
          {quiet.length > 0 ? (
            <Box flexDirection="row" flexWrap="wrap" flexShrink={0} data-gloom-role="askg-names" style={CHIPS_STYLE}>
              {quiet.map((entry) => (
                <Box key={entry.symbol} data-gloom-role="askg-name" style={{ maxWidth: "100%" }}>
                  <ListingLink listing={entry} onOpen={onOpen} chip compact={compactNames} />
                </Box>
              ))}
            </Box>
          ) : null}
          {positions ? <PositionsCard offer={positions} /> : null}
          {market.length > 0 ? (
            <SignalGroup {...actions} label="In the market" lead={own.length === 0} signals={market} onExplain={onExplain} />
          ) : null}
        </Box>
      ) : null}
    </>
  );
}
