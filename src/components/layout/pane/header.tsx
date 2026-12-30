import { Box, Text, useActionShortcut, useNativeRenderer, useRendererHost, useUiCapabilities } from "../../../ui";
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { PaneQuickSettingIcon } from "../../../types/plugin";
import { colors, floatingPaneTitleBg, paneTitleBg, paneTitleText } from "../../../theme/colors";
import { paneTitleTone } from "../../../theme/tone-contrast";
import { WEB_CELL_WIDTH } from "../../../theme/font-scale";
import { displayWidth, truncateToDisplayWidth } from "../../../utils/format";
import { capturePointerDrag } from "../../../ui/pointer-drag";
import { Tabs } from "../../ui/tabs";
import { Divider } from "../../ui/display";
import { ICON_GLYPHS, Icon, IconButton } from "../../ui/icon";
import { TerminalHoverLabel, terminalHoverLabelSide } from "../../ui/terminal-hover-label";
import { Button } from "../../ui/button";
import { t } from "../../../i18n";
import { PaneFooterSegmentView, type PaneFooterSegment } from "./footer";
import type { HeaderListing, PaneHeaderTabsRegistration } from "./header-tabs";
import { nativePaneHeaderRows } from "./sizing";
import { paneTitleWithoutLink } from "./link-note";
import { findTitleTicker } from "./title";

const PANE_HEADER_HEIGHT = 1;
const PANE_HEADER_GRIP = ":: ";
export const PANE_HEADER_ACTION = " ... ";
/** The pane's docs: the same width shown or blank, so the title never shifts. */
export const PANE_HEADER_HELP = " ? ";
export const PANE_HEADER_CLOSE = " x ";
/**
 * Desktop: narrower than this many cells, a header leaves Ask Gloom out (the pane menu and the key
 * still ask), so the title keeps room and the `?`, the menu and the close button sit where they always do.
 */
export const PANE_HEADER_ASK_MIN_WIDTH = 32;
/**
 * Desktop and web: the least a header is wide, in cells, to hold a stack's tabs and the shown pane's
 * own strip side by side.
 */
const PANE_HEADER_TWO_STRIPS_MIN_WIDTH = 56;
/** Same width as the close mark, so the header hit areas stay put. */
export const PANE_HEADER_RESTORE = " - ";
const PANE_HEADER_LOCK = " 🔒 ";
const HIDDEN_HEADER_BUTTON = { visibility: "hidden" } as const;
/** Desktop and web: how far the active title-bar tab reaches past the header's bottom rule into the pane. */
const HEADER_TAB_OVERHANG_PX = 1;
/** Terminal: between two tabs of a stack, and the most of a title one tab shows. */
const STACK_TAB_SEPARATOR = " │ ";
const STACK_TAB_MAX_WIDTH = 16;

/**
 * Panes stacked in one spot of the dock: the header names each as a tab in
 * place of the title, the one shown first among equals.
 */
export interface PaneHeaderStack {
  /** In tab order. */
  tabs: ReadonlyArray<{ id: string; title: string }>;
  /** The pane shown. */
  active: string;
  /** A click on a tab: show that pane. */
  onSelect: (id: string) => void;
  /** A press on a tab, in place of the header's: a drag moves that pane out of the stack. */
  onTabMouseDown?: (id: string, event: any) => void;
}

/** Terminal: the least a tab that is not shown keeps when a stack is cut to fit: a letter and the ellipsis. */
const STACK_TAB_MIN_WIDTH = 4;
/** Terminal: between the last tab named and the count of those left out. */
const STACK_TAB_MORE_GAP = " ";

/** Terminal: one tab of a stack as its header lays it out (`terminalStackTabSpans`). */
export interface StackTabSpan {
  /** The tab's place in the stack; for the `more` count, the tab a press on it shows. */
  index: number;
  /** Cells from where the title starts (after the grip). */
  start: number;
  text: string;
  /** The count of the tabs left out (`+2`), which a press steps through. */
  more?: true;
}

/**
 * Terminal: the tabs of a stack its header shows in `width` cells, as text and where each starts, in
 * cells from where the title starts (after the grip); `index` is the tab's place in the stack.
 */
export function terminalStackTabSpans(
  titles: readonly string[],
  activeIndex = -1,
  width = Number.POSITIVE_INFINITY,
): StackTabSpan[] {
  const labels = titles.map((title) => truncateToDisplayWidth(title, STACK_TAB_MAX_WIDTH));
  const separator = STACK_TAB_SEPARATOR.length;
  const natural = labels.reduce((sum, label) => sum + displayWidth(label), 0) + separator * Math.max(0, labels.length - 1);
  let texts: Array<string | null> = labels;
  let more: { index: number; text: string } | null = null;
  if (natural > width && activeIndex >= 0 && activeIndex < labels.length) {
    const shownLabel = labels[activeIndex]!;
    const others = labels.map((_, index) => index).filter((index) => index !== activeIndex);
    const moreWidth = (count: number) => (count > 0 ? STACK_TAB_MORE_GAP.length + `+${count}`.length : 0);
    let kept: number[] = [];
    let share = 0;
    for (let keep = others.length; keep >= 1; keep -= 1) {
      const room = width - displayWidth(shownLabel) - separator * keep - moreWidth(others.length - keep);
      if (Math.floor(room / keep) >= STACK_TAB_MIN_WIDTH) {
        kept = others.slice(0, keep);
        share = Math.floor(room / keep);
        break;
      }
    }
    const left = others.filter((index) => !kept.includes(index));
    const count = left.length > 0 ? `+${left.length}` : null;
    let shown = shownLabel;
    if (kept.length === 0) {
      const room = width - moreWidth(left.length);
      shown = truncateToDisplayWidth(shownLabel, room >= Math.min(STACK_TAB_MIN_WIDTH, displayWidth(shownLabel)) ? room : width);
    }
    texts = labels.map((label, index) => (
      index === activeIndex ? shown : kept.includes(index) ? truncateToDisplayWidth(label, share) : null
    ));
    const used = texts.reduce<number>((sum, text) => sum + (text === null ? 0 : displayWidth(text)), 0)
      + separator * kept.length;
    if (count && used + moreWidth(left.length) <= width) {
      more = { index: left.find((index) => index > activeIndex) ?? left[0]!, text: count };
    }
  }
  texts = distinctTabTexts(titles, texts);
  let start = 0;
  const spans: StackTabSpan[] = [];
  texts.forEach((text, index) => {
    if (text === null) return;
    spans.push({ index, start, text });
    start += displayWidth(text) + separator;
  });
  if (more) {
    const last = spans.at(-1);
    spans.push({ index: more.index, start: last ? last.start + displayWidth(last.text) + STACK_TAB_MORE_GAP.length : 0, text: more.text, more: true });
  }
  return spans;
}

/**
 * Tabs whose cut titles read the same (Economic Calendar and Economic Statistics both `Eco…`) name what tells them
 * apart in the same cells: past the words their titles share (`Cal…`, `Sta…`), and a second pane of one title its
 * number (`Eco…`, `Ec…2`).
 */
function distinctTabTexts(titles: readonly string[], texts: ReadonlyArray<string | null>): Array<string | null> {
  const groups = new Map<string, number[]>();
  texts.forEach((text, index) => {
    if (text !== null) groups.set(text, [...(groups.get(text) ?? []), index]);
  });
  const distinct = [...texts];
  for (const indices of groups.values()) {
    if (indices.length < 2) continue;
    const words = indices.map((index) => titles[index]!.trim().split(/\s+/));
    const sameTitle = indices.every((index) => titles[index] === titles[indices[0]!]);
    let shared = 0;
    while (!sameTitle && words.every((title) => title.length > shared + 1 && title[shared] === words[0]![shared])) shared += 1;
    const seen = new Map<string, number>();
    indices.forEach((index, member) => {
      const width = displayWidth(texts[index]!);
      const count = (seen.get(titles[index]!) ?? 0) + 1;
      seen.set(titles[index]!, count);
      const number = count > 1 ? String(count) : "";
      const name = sameTitle ? titles[index]! : words[member]!.slice(shared).join(" ");
      distinct[index] = `${truncateToDisplayWidth(name, Math.max(1, width - number.length))}${number}`;
    });
  }
  return distinct;
}

/** Terminal: the cells before a header's title: the grip, after the corner a focused or floating pane draws. */
export function paneHeaderTitleStart(framed: boolean): number {
  return (framed ? 2 : 0) + PANE_HEADER_GRIP.length;
}

/** Terminal: what a header's quick settings, lock and `?` take after its title. */
export function terminalHeaderTrailingWidth(
  quickSettings: ReadonlyArray<Pick<PaneHeaderQuickSetting, "icon">>,
  locked: boolean,
  help: boolean,
): number {
  return quickSettings.reduce((total, setting) => total + displayWidth(quickSettingText(setting)), 0)
    + (locked ? displayWidth(PANE_HEADER_LOCK) : 0)
    + (help ? PANE_HEADER_HELP.length : 0);
}

/**
 * Terminal: the cells a header leaves its title (or a stack's tabs): its
 * width less the frame a focused, floating or fullscreen pane draws, the
 * grip, what follows the title (`trailing`), the menu and the corner mark a
 * floating or fullscreen pane has.
 */
export function terminalHeaderTitleWidth(
  width: number,
  { framed, corner, trailing }: { framed: boolean; corner: boolean; trailing: number },
): number {
  const frame = framed ? 4 : 0;
  const cornerWidth = corner ? PANE_HEADER_CLOSE.length : 0;
  return Math.max(0, width - frame - PANE_HEADER_GRIP.length - trailing - PANE_HEADER_ACTION.length - cornerWidth);
}

/** Terminal: a stack's tabs as `terminalStackTabSpans` lays them out, the shown one in `activeFg`, the rest dim, padded to `width` with `pad`. */
function TerminalStackTabs({ stack, spans, width, activeFg, pad }: {
  stack: PaneHeaderStack;
  spans: ReturnType<typeof terminalStackTabSpans>;
  width: number;
  activeFg: string;
  pad: boolean;
}) {
  let left = width;
  const parts: Array<{ key: string; text: string; fg: string }> = [];
  spans.forEach((span, position) => {
    if (span.more) {
      parts.push({ key: "more-gap", text: STACK_TAB_MORE_GAP, fg: colors.textDim });
      parts.push({ key: "more", text: span.text, fg: colors.textDim });
      return;
    }
    const tab = stack.tabs[span.index]!;
    if (position > 0) parts.push({ key: `sep:${tab.id}`, text: STACK_TAB_SEPARATOR, fg: colors.border });
    parts.push({ key: tab.id, text: span.text, fg: tab.id === stack.active ? activeFg : colors.textDim });
  });
  return (
    <>
      {parts.map((part) => {
        const text = truncateToDisplayWidth(part.text, Math.max(0, left));
        left -= displayWidth(text);
        return text ? <Text key={part.key} fg={part.fg} selectable={false}>{text}</Text> : null;
      })}
      {pad && left > 0 && <Text fg={activeFg} selectable={false}>{" ".repeat(left)}</Text>}
    </>
  );
}

/**
 * Desktop and web: whether a header of `width` cells keeps one strip, its
 * stack's. The pane then draws its own strip as the first row of its body,
 * as the terminal does, at the pane's full width, and the stack's tabs go by
 * each pane's name without the note of what it follows.
 */
export function paneHeaderHoldsOneStrip(stack: PaneHeaderStack | null | undefined, width: number): boolean {
  return !!stack && stack.tabs.length > 1 && width > 0 && width < PANE_HEADER_TWO_STRIPS_MIN_WIDTH;
}

/** The place of the tab a stack shows among its tabs. */
function stackActiveIndex(stack: PaneHeaderStack): number {
  return stack.tabs.findIndex((tab) => tab.id === stack.active);
}

/** Terminal: how wide a stack's tabs are as laid out. */
function stackSpansWidth(spans: ReturnType<typeof terminalStackTabSpans>): number {
  const last = spans.at(-1);
  return last ? last.start + displayWidth(last.text) : 0;
}

/** Header props forwarded unchanged by PaneWrapper and FloatingPaneWrapper. */
export interface PaneHeaderChromeProps {
  /**
   * Desktop and web: the ticker of a single-ticker pane, drawn where its title names it as a
   * control that opens ticker search for the pane (`onTitleTickerPress`).
   */
  titleTicker?: string | null;
  onTitleTickerPress?: () => void;
  windowModeSelected?: boolean;
  locked?: boolean;
  showActions?: boolean;
  quickSettings?: PaneHeaderQuickSetting[];
  /** Desktop and web: the clock of delayed data (`paneDelayClock`), beside the title; a press opens what lifts the delay. */
  delayClock?: PaneFooterSegment | null;
  /** Panes stacked in this spot: their tabs replace the title. */
  stack?: PaneHeaderStack | null;
  onHeaderMouseMove?: (event: any) => void;
  onHeaderMouseDown?: (event: any) => void;
  onHeaderMouseDrag?: (event: any) => void;
  onHeaderMouseDragEnd?: (event: any) => void;
  onHeaderContextMenu?: (event: any) => void;
  onActionMouseDown?: (event: any) => void;
  /** The `?`: this pane's entry in DOCS. Absent, the header draws no `?`. */
  onHelpMouseDown?: (event: any) => void;
  /**
   * Desktop: the button beside the `?` that asks Ask Gloom about this pane.
   * The terminal reaches it from the pane menu and the key instead.
   */
  onAskMouseDown?: (event: any) => void;
  /** Pane fullscreen. The corner mark leaves fullscreen instead of closing. */
  fullscreen?: boolean;
  onRestoreMouseDown?: (event: any) => void;
  /**
   * Desktop and web: controls of whatever holds the pane, drawn at the header's
   * right end in place of its own menu. A pane embedded in another has its host's here.
   */
  trailing?: ReactNode;
}

interface PaneHeaderProps extends PaneHeaderChromeProps {
  listing?: HeaderListing | null;
  title: string;
  width: number;
  focused: boolean;
  floating?: boolean;
  /** Desktop only: the pane's primary tab strip, drawn as title-bar tabs. */
  tabs?: PaneHeaderTabsRegistration | null;
  /** The body colour the active title-bar tab opens into. */
  bodyBackground?: string;
  /**
   * Desktop: a 1px line is drawn over the header's first row (a dock divider
   * above it, or a floating pane's border). The header mirrors it with padding
   * so its contents centre between the visible lines.
   */
  topRule?: boolean;
  /** Desktop only: the header is a popped-out window's title bar. */
  titleBar?: PaneHeaderTitleBar | null;
  onCloseMouseDown?: (event: any) => void;
}

/**
 * A popped-out window has no title bar of its own: the pane header is it. The
 * window moves by it and closes by its own controls, so there is no grip and
 * no close button.
 */
interface PaneHeaderTitleBar {
  /** Height in cells. */
  rows: number;
  /** Sits in the window's title-bar overlay, beside the macOS traffic lights. */
  overlay: boolean;
  /** Cells kept clear before the title for the traffic lights. */
  leadingInset: number;
  /** Drawn after the pane actions: the Windows window buttons. */
  trailing?: ReactNode;
}

/** A quick setting's terminal button: its glyph with a space either side. */
function quickSettingText(setting: { icon: PaneHeaderQuickSetting["icon"] }): string {
  return ` ${ICON_GLYPHS[setting.icon]} `;
}

export interface PaneHeaderQuickSetting {
  key: string;
  icon: PaneQuickSettingIcon;
  label: string;
  description?: string;
  active: boolean;
  onMouseDown?: (event: any) => void;
}

/**
 * What a quick setting says it is: its name and whether it is on. The
 * desktop's tooltip and the terminal's hover label read the same.
 */
function quickSettingTitle(setting: Pick<PaneHeaderQuickSetting, "label" | "active">): string {
  return `${t(setting.label)}: ${t(setting.active ? "on" : "off")}`;
}

/**
 * Terminal: where the label of the quick setting under the pointer goes in
 * its header's row, in cells from the header's left edge, and its text with
 * a space either side. It sits over the row beside the glyph, so nothing in
 * the header moves and the title keeps its width: after the glyph when it
 * fits before the frame's corner, else before it, else on the roomier side,
 * cut to fit (`terminalHoverLabelSide`).
 */
function terminalQuickSettingLabelPlacement(
  label: string,
  { buttonStart, buttonWidth, width, framed }: {
    /** Cells from the header's left edge to the setting's button (its glyph and the space either side). */
    buttonStart: number;
    buttonWidth: number;
    width: number;
    /** A focused, floating or fullscreen pane: the row starts and ends in the frame's corners. */
    framed: boolean;
  },
): { left: number; text: string } | null {
  const corner = framed ? 2 : 0;
  const placement = terminalHoverLabelSide(label, {
    before: Math.max(0, buttonStart - corner),
    after: Math.max(0, width - corner - (buttonStart + buttonWidth)),
  });
  if (!placement) return null;
  return {
    left: placement.side === "after" ? buttonStart + buttonWidth : buttonStart - displayWidth(placement.text),
    text: placement.text,
  };
}

/** Terminal: where each quick setting's button starts, in cells from the header's left edge, after `start`. */
function quickSettingButtonStarts(quickSettings: readonly PaneHeaderQuickSetting[], start: number): number[] {
  let at = start;
  return quickSettings.map((setting) => {
    const buttonStart = at;
    at += displayWidth(quickSettingText(setting));
    return buttonStart;
  });
}

/**
 * Terminal: the hovered quick setting's name and state, drawn over the
 * header's own row (`terminalQuickSettingLabelPlacement`) in the tooltip surface.
 */
function TerminalQuickSettingLabel({ setting, buttonStart, width, framed }: {
  setting: PaneHeaderQuickSetting;
  buttonStart: number;
  width: number;
  framed: boolean;
}) {
  const placement = terminalQuickSettingLabelPlacement(quickSettingTitle(setting), {
    buttonStart,
    buttonWidth: displayWidth(quickSettingText(setting)),
    width,
    framed,
  });
  if (!placement) return null;
  return <TerminalHoverLabel text={placement.text} left={placement.left} role="pane-quick-setting-label" />;
}

function TerminalPaneButton({
  text,
  fg,
  role,
  onMouseDown,
  onMouseOver,
  onMouseOut,
}: {
  text: string;
  fg: string;
  role: string;
  onMouseDown?: (event: any) => void;
  onMouseOver?: () => void;
  onMouseOut?: () => void;
}) {
  return (
    <Box
      height={1}
      width={displayWidth(text)}
      flexDirection="row"
      data-gloom-role={role}
      data-gloom-interactive={onMouseDown ? "true" : undefined}
      onMouseDown={onMouseDown}
      onMouseOver={onMouseOver}
      onMouseOut={onMouseOut}
    >
      <Text fg={fg} selectable={false}>{text}</Text>
    </Box>
  );
}

/**
 * The ticker in a single-ticker pane's title: a ghost button in the title's own type, marked
 * with the chevron a query bar's choices carry, that opens ticker search for the pane. It sits
 * where the title's text put the ticker, so only the chevron and the hover fill tell it apart.
 */
function PaneTitleTicker({ symbol, color, onPress }: {
  symbol: string;
  color: string;
  onPress: () => void;
}) {
  const searchShortcut = useActionShortcut("ticker-search");
  const label = "Change ticker";
  // A span in the title's line, so the title still ends in one ellipsis. The button's inset goes
  // into the space before it, so the ticker's letters stay where the title's text put them. On the
  // title's baseline: the title's line is trimmed to its capitals (styles.css), and WebKit puts a
  // box aligned to the line's top at the trimmed edge, which dropped the ticker by the trim and
  // cut its letters at the bottom.
  return (
    <Text
      data-gloom-role="pane-title-ticker"
      style={{ display: "inline-flex", verticalAlign: "baseline", marginLeft: "calc(-1 * var(--gloom-space-xs))" }}
    >
      <Button
        label={label}
        title={searchShortcut ? `${t(label)} (${searchShortcut})` : t(label)}
        variant="plain"
        compact
        stopPropagation
        onPress={onPress}
      >
        <Text fg={color} selectable={false} style={{ fontWeight: "var(--gloom-weight-bold)" }}>{symbol}</Text>
        <Text style={{ display: "inline-flex", marginLeft: "var(--gloom-space-xs)" }}>
          <Icon name="chevron-down" size={9} color={colors.textMuted} />
        </Text>
      </Button>
    </Text>
  );
}

/** Test the complete line with the real ticker button, including its padding and chevron. */
function ListingName({ name }: { name: string }) {
  const id = useId();
  const fit = useCallback(() => {
    if (typeof document === "undefined") return;
    const node = document.querySelector<HTMLElement>(`[data-listing-name="${id}"]`);
    const title = node?.parentElement;
    if (!node || !title) return;
    node.style.display = "inline";
    if (title.scrollWidth > title.clientWidth) node.style.display = "none";
  }, [id]);
  // The delay clock and the tabs take or free room beside the title while the header keeps its width,
  // so the line is measured on every header render. The observer covers a resize that renders nothing.
  useLayoutEffect(fit);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const header = document.querySelector(`[data-listing-name="${id}"]`)?.closest('[data-gloom-role="pane-header"]');
    if (!header) return;
    const observer = new ResizeObserver(fit);
    observer.observe(header);
    return () => observer.disconnect();
  }, [fit, id]);
  return <Text data-listing-name={id}>{name} </Text>;
}

export function PaneHeader({
  title: fullTitle,
  listing,
  titleTicker = null,
  onTitleTickerPress,
  width,
  focused,
  windowModeSelected = false,
  floating = false,
  locked = false,
  showActions = false,
  quickSettings = [],
  delayClock = null,
  tabs = null,
  stack = null,
  bodyBackground,
  topRule = false,
  titleBar = null,
  onHeaderMouseMove,
  onHeaderMouseDown,
  onHeaderMouseDrag,
  onHeaderMouseDragEnd,
  onHeaderContextMenu,
  onActionMouseDown,
  onHelpMouseDown,
  onAskMouseDown,
  onCloseMouseDown,
  fullscreen = false,
  onRestoreMouseDown,
  trailing,
}: PaneHeaderProps) {
  const { nativePaneChrome, titleBarOverlay, nativeWindowChrome = titleBarOverlay } = useUiCapabilities();
  const rendererHost = useRendererHost();
  const nativeRenderer = useNativeRenderer();
  const menuShortcut = useActionShortcut("pane-menu");
  const closeShortcut = useActionShortcut("pane-close");
  const fullscreenShortcut = useActionShortcut("pane-fullscreen");
  const askShortcut = useActionShortcut("pane-ask");
  const terminalHeaderRef = useRef<unknown>(null);
  // Terminal: the quick setting under the pointer, whose label the header shows.
  const [hoveredQuickSetting, setHoveredQuickSetting] = useState<string | null>(null);
  const visuallyFocused = focused || windowModeSelected;
  const backgroundColor = floating ? floatingPaneTitleBg(visuallyFocused) : paneTitleBg(visuallyFocused);
  const baseTitle = paneTitleWithoutLink(fullTitle);
  const title = nativePaneChrome || width < 60 ? baseTitle : fullTitle;
  const name = !stack && listing?.title === baseTitle ? listing.name : undefined;
  const actionText = onActionMouseDown ? PANE_HEADER_ACTION : "     ";
  const helpText = onHelpMouseDown ? (showActions ? PANE_HEADER_HELP : "   ") : "";
  const closeText = fullscreen ? PANE_HEADER_RESTORE : floating ? PANE_HEADER_CLOSE : "";
  const onCornerMouseDown = fullscreen ? onRestoreMouseDown : onCloseMouseDown;
  const lockText = locked ? PANE_HEADER_LOCK : "";
  const terminalQuickSettingsWidth = terminalHeaderTrailingWidth(quickSettings, locked, !!onHelpMouseDown);
  const textColor = paneTitleText(visuallyFocused, floating);
  const tickerAt = titleTicker ? findTitleTicker(title, titleTicker) : null;
  const topInset = topRule ? 1 : 0;
  const handleTerminalHeaderMouseDown = useCallback((event: any) => {
    capturePointerDrag(nativeRenderer, terminalHeaderRef.current);
    onHeaderMouseDown?.(event);
  }, [nativeRenderer, onHeaderMouseDown]);
  // The whole bar moves the pane: the grip, the title, the empty space and its
  // padding. Tabs and buttons stop the press before it gets here. A fullscreen
  // pane cannot move, so there the bar moves the desktop window instead.
  const windowDrag = Boolean(titleBar) || (fullscreen && titleBarOverlay === true && nativeWindowChrome === true);
  const beginPaneDrag = (event: { stopPropagation?: () => void; target?: unknown }) => {
    event.stopPropagation?.();
    // A press on one of a stack's tabs moves that pane, not the one shown.
    const tabId = stack?.onTabMouseDown ? stackTabOfTarget(event.target) : null;
    if (tabId && stack?.onTabMouseDown) {
      stack.onTabMouseDown(tabId, event);
      return;
    }
    onHeaderMouseDown?.(event);
  };
  const shortStackTabs = nativePaneChrome === true;
  const stackTabItems = useMemo(
    () => stack?.tabs.map((tab) => ({ label: shortStackTabs ? paneTitleWithoutLink(tab.title) : tab.title, value: tab.id })) ?? null,
    [shortStackTabs, stack?.tabs],
  );
  const beginWindowDrag = (event?: { stopPropagation?: () => void; detail?: number }) => {
    event?.stopPropagation?.();
    if (titleBar) {
      onHeaderMouseDown?.(event);
      return;
    }
    void rendererHost.startWindowDrag?.(event);
  };
  const barHandlers = windowDrag
    ? { onMouseDown: beginWindowDrag }
    : { onMouseDown: beginPaneDrag, onMouseDrag: onHeaderMouseDrag, onMouseDragNudge: onHeaderMouseDrag, onMouseDragEnd: onHeaderMouseDragEnd };

  if (nativePaneChrome) {
    // Focused, the rule is the accent; otherwise the one hairline.
    const ruleColor = visuallyFocused ? colors.borderFocused : "var(--gloom-hairline)";
    // Title-bar tabs, the pane's own and a stack's alike: the strip hangs over
    // the header's rules, and past the bottom one into the pane, so the active
    // tab's box opens into the pane (styles.css).
    const headerTabStripStyle = {
      alignSelf: "stretch",
      marginTop: -topInset,
      marginBottom: -(1 + HEADER_TAB_OVERHANG_PX),
      // Undoes the negative top margin for what is centred in the strip:
      // the overflow chevron, and the tab labels (styles.css).
      "--pane-tab-top-inset": `${topInset}px`,
      // How far the active tab reaches past the rule into the pane.
      "--pane-tab-overhang": `${HEADER_TAB_OVERHANG_PX}px`,
      // The active tab's box opens into the pane over the bottom rule
      // (styles.css), drawn in the rule's colour so the two are one line.
      "--pane-tab-border": ruleColor,
      // Until the strip has measured the surface under the tab (top-surface.ts).
      "--pane-tab-active-bg": bodyBackground ?? colors.bg,
      // The active tab reads as active whenever the pane is focused, even
      // while a detail or field inside the pane owns the keyboard.
      "--pane-tab-active-fg": visuallyFocused ? colors.textBright : colors.text,
    } as const;
    // No width of its own: it stretches across its pane, so it follows a
    // frame a resize sizes outside React.
    return (
      <Box
        height={titleBar?.rows ?? nativePaneHeaderRows()}
        backgroundColor={backgroundColor}
        flexDirection="row"
        data-gloom-role="pane-header"
        data-titlebar-overlay={titleBar?.overlay ? "true" : undefined}
        data-floating={floating ? "true" : "false"}
        data-focused={focused ? "true" : "false"}
        data-window-mode-selected={windowModeSelected ? "true" : "false"}
        data-drag-surface={windowDrag ? "window" : "pane"}
        {...barHandlers}
        onMouseMove={onHeaderMouseMove}
        onContextMenu={onHeaderContextMenu}
        style={{
          // One 1px rule at the bottom, painted inside the header, mirrored by
          // 1px of padding at the top where the pane's divider or floating border
          // sits, so everything centred in the content box is centred between
          // the two visible lines. Title-bar tabs end on the same edge and the
          // active one covers the rule.
          paddingInline: titleBar
            ? `${6 + titleBar.leadingInset * WEB_CELL_WIDTH}px ${titleBar.trailing ? 0 : 6}px`
            : "var(--gloom-inset)",
          paddingTop: topInset,
          paddingBottom: 1,
          // A window title bar also keeps the window's top edge its own colour.
          boxShadow: titleBar
            ? `inset 0 -1px 0 ${ruleColor}, 0 -1px 0 ${backgroundColor}, inset 0 1px 0 ${backgroundColor}`
            : `inset 0 -1px 0 ${ruleColor}`,
        }}
      >
        {!titleBar && (
          <Box data-gloom-role="pane-grip" flexShrink={0} flexDirection="row" alignItems="center" style={{ alignSelf: "stretch", marginRight: "var(--gloom-space-xs)" }}>
            <Icon name="grip" size={12} color={visuallyFocused ? colors.borderFocused : colors.textMuted} />
          </Box>
        )}
        {stack && stackTabItems ? (
          // The panes stacked here, in place of the title: the same title-bar
          // tabs as a pane's own strip. A press on one moves that pane
          // (beginPaneDrag), so the strip lets it through to the header.
          <Box
            data-gloom-role="pane-stack-tabs"
            flexShrink={1}
            minWidth={0}
            style={{ ...headerTabStripStyle, ...(tabs ? { maxWidth: "40%" } : {}) }}
          >
            <Tabs
              tabs={stackTabItems}
              activeValue={stack.active}
              onSelect={stack.onSelect}
              variant="header"
              background={backgroundColor}
              focused={visuallyFocused}
              keyboardNavigation={false}
              paneMenu={false}
            />
          </Box>
        ) : (
          /* Full header height, so trimming the title to its capitals never lets
             this clip cut descenders. */
          <Box data-gloom-role="pane-header-chrome" minWidth={0} flexShrink={tabs ? 0 : 1} overflow="hidden" flexDirection="row" alignItems="center" style={{ alignSelf: "stretch", ...(tabs ? { maxWidth: "40%" } : {}) }}>
            <Text
              fg={textColor}
              selectable={false}
              data-gloom-role="pane-title"
              title={fullTitle}
              style={{
                // Focus changes the colour, never the weight: a bold title would
                // change width as the pane takes and loses focus.
                fontWeight: 700,
                flexShrink: 1,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {tickerAt && onTitleTickerPress ? (
                <>
                  {title.slice(0, tickerAt.start)}
                  {name && <ListingName key={baseTitle} name={name} />}
                  <PaneTitleTicker
                    symbol={title.slice(tickerAt.start, tickerAt.end)}
                    color={textColor}
                    onPress={onTitleTickerPress}
                  />
                  {title.slice(tickerAt.end)}
                </>
              ) : name && listing ? <>{baseTitle.slice(0, -listing.code.length)}<ListingName key={baseTitle} name={name} />{listing.code}</> : title}
            </Text>
          </Box>
        )}
        {stack && tabs && (
          // Two strips, two roles: the panes stacked here, then the views of
          // the one shown. The rule keeps them from reading as one strip.
          <Box flexDirection="row" flexShrink={0} style={{ alignSelf: "stretch", marginLeft: "var(--gloom-space-sm)", paddingBlock: "var(--gloom-space-xs)" }}>
            <Divider orientation="vertical" />
          </Box>
        )}
        {tabs && (
          <Box
            data-gloom-role="pane-header-tabs"
            flexShrink={1}
            minWidth={0}
            onMouseDown={(event: any) => {
              // Tabs select on click; the header must not start a pane drag.
              event.stopPropagation?.();
            }}
            style={{ ...headerTabStripStyle, marginLeft: "var(--gloom-space-sm)" }}
          >
            <Tabs
              tabs={tabs.tabs}
              dense={tabs.dense}
              activeValue={tabs.activeValue}
              onSelect={tabs.onSelect}
              variant="header"
              background={backgroundColor}
              focused={tabs.focused}
              keyboardNavigation={tabs.keyboardNavigation}
              onAdd={tabs.onAdd}
              addLabel={tabs.addLabel}
              onReorder={tabs.onReorder}
              onDrag={windowDrag && !tabs.onReorder ? beginWindowDrag : undefined}
              closeMode={tabs.closeMode}
              paneMenu={tabs.paneMenu}
            />
          </Box>
        )}
        {delayClock && (
          <Box data-gloom-role="pane-delay-clock" flexShrink={0}>
            <PaneFooterSegmentView segment={delayClock} focused={focused} />
          </Box>
        )}
        {quickSettings.map((setting) => (
          <Box key={setting.key} data-gloom-role="pane-quick-setting" data-setting-key={setting.key} style={showActions || setting.active ? undefined : HIDDEN_HEADER_BUTTON}>
            <IconButton
              icon={setting.icon}
              label={quickSettingTitle(setting)}
              pressed={setting.active}
              onPress={setting.onMouseDown ? (event) => setting.onMouseDown?.(event) : undefined}
            />
          </Box>
        ))}
        <Box data-gloom-role="pane-header-space" flexGrow={1} minWidth={0} />
        {locked && (
          <Box data-gloom-role="pane-lock">
            <IconButton icon="lock" label="Locked: the close shortcut leaves this pane open" color={colors.textMuted} />
          </Box>
        )}
        {onAskMouseDown && width >= PANE_HEADER_ASK_MIN_WIDTH && (
          // Hidden rather than swapped for a spacer while the pane is not
          // focused or hovered: it keeps its width, so showing it moves nothing.
          <Box data-gloom-role="pane-ask" style={showActions ? undefined : HIDDEN_HEADER_BUTTON}>
            <IconButton
              icon="ask"
              label="Ask Gloom about this pane"
              shortcut={askShortcut || undefined}
              onPress={showActions ? (event) => onAskMouseDown(event) : undefined}
            />
          </Box>
        )}
        {onHelpMouseDown && (
          <Box data-gloom-role="pane-help">
            {showActions ? (
              <IconButton
                icon="help"
                label="Docs for this pane"
                onPress={(event) => onHelpMouseDown(event)}
              />
            ) : <Box width={2} />}
          </Box>
        )}
        {trailing ? (
          <Box
            data-gloom-role="pane-header-trailing"
            flexDirection="row"
            alignItems="center"
            flexShrink={0}
            onMouseDown={(event: any) => {
              // Its controls act on a press; the header must not take it for a drag.
              event.stopPropagation?.();
            }}
          >
            {trailing}
          </Box>
        ) : (
          <Box data-gloom-role="pane-action">
            {onActionMouseDown ? (
              <IconButton
                icon="more"
                label="Pane actions"
                shortcut={menuShortcut || undefined}
                hasPopup="menu"
                onPress={onActionMouseDown ? (event) => onActionMouseDown(event) : undefined}
              />
            ) : <Box width={2} />}
          </Box>
        )}
        {(fullscreen || (floating && !titleBar)) && (
          <Box data-gloom-role={fullscreen ? "pane-restore" : "pane-close"} marginLeft={1}>
            <IconButton
              icon={fullscreen ? "minimize" : "close"}
              label={fullscreen ? "Exit fullscreen" : "Close pane"}
              shortcut={(fullscreen ? fullscreenShortcut : closeShortcut) || undefined}
              onPress={onCornerMouseDown ? (event) => onCornerMouseDown(event) : undefined}
            />
          </Box>
        )}
        {titleBar?.trailing}
      </Box>
    );
  }

  // Terminal: the quick settings' buttons, the first `start` cells in, and
  // the label of the one under the pointer, which the header draws last.
  const terminalQuickSettings = (start: number, framed: boolean) => {
    const starts = quickSettingButtonStarts(quickSettings, start);
    const hovered = quickSettings.findIndex((setting) => setting.key === hoveredQuickSetting);
    return {
      buttons: quickSettings.map((setting) => (
        <TerminalPaneButton
          key={setting.key}
          text={quickSettingText(setting)}
          fg={setting.active ? paneTitleTone(colors.borderFocused, visuallyFocused, floating) : colors.textDim}
          role="pane-quick-setting"
          onMouseDown={setting.onMouseDown}
          onMouseOver={() => setHoveredQuickSetting(setting.key)}
          onMouseOut={() => setHoveredQuickSetting((current) => (current === setting.key ? null : current))}
        />
      )),
      label: hovered >= 0
        ? <TerminalQuickSettingLabel setting={quickSettings[hovered]!} buttonStart={starts[hovered]!} width={width} framed={framed} />
        : null,
    };
  };

  const framed = visuallyFocused || floating || fullscreen;
  const borderColor = visuallyFocused ? colors.borderFocused : colors.border;
  const titleWidth = terminalHeaderTitleWidth(width, { framed, corner: closeText.length > 0, trailing: terminalQuickSettingsWidth });
  const named = name && listing ? baseTitle.slice(0, -listing.code.length) + name + " " + listing.code : null;
  const shown = named && displayWidth(named) <= titleWidth ? named + title.slice(baseTitle.length) : title;
  const clippedTitle = truncateToDisplayWidth(shown, titleWidth);
  const spans = stack ? terminalStackTabSpans(stack.tabs.map((tab) => tab.title), stackActiveIndex(stack), titleWidth) : null;
  const titleShown = spans ? Math.min(titleWidth, stackSpansWidth(spans)) : displayWidth(clippedTitle);
  const fill = framed
    ? "─".repeat(Math.max(0, Math.max(0, width - 4) - PANE_HEADER_GRIP.length - titleShown - terminalQuickSettingsWidth - actionText.length - closeText.length))
    : "";
  const padding = framed ? "" : " ".repeat(Math.max(0, titleWidth - displayWidth(clippedTitle)));
  // After the frame's corner (when framed), the grip and the title (padded when unframed).
  const terminalSettings = terminalQuickSettings((framed ? 2 + titleShown : titleWidth) + PANE_HEADER_GRIP.length, framed);

  return (
    <Box
      ref={terminalHeaderRef}
      height={PANE_HEADER_HEIGHT}
      width={width}
      backgroundColor={backgroundColor}
      flexDirection="row"
      onMouseDown={handleTerminalHeaderMouseDown}
      onMouseMove={onHeaderMouseMove}
      onMouseDrag={onHeaderMouseDrag}
      onMouseDragEnd={onHeaderMouseDragEnd}
    >
      {framed && <Text fg={borderColor} selectable={false}>{"┌─"}</Text>}
      {stack && spans ? (
        <>
          <Text fg={textColor} selectable={false}>{PANE_HEADER_GRIP}</Text>
          <TerminalStackTabs stack={stack} spans={spans} width={titleWidth} activeFg={textColor} pad={!framed} />
        </>
      ) : (
        <Text fg={textColor} selectable={false}>{`${PANE_HEADER_GRIP}${clippedTitle}${padding}`}</Text>
      )}
      {terminalSettings.buttons}
      {fill && <Text fg={borderColor} selectable={false}>{fill}</Text>}
      {locked && <TerminalPaneButton text={lockText} fg={colors.textMuted} role="pane-lock" />}
      {helpText && (
        <TerminalPaneButton text={helpText} fg={textColor} role="pane-help" onMouseDown={showActions ? onHelpMouseDown : undefined} />
      )}
      <TerminalPaneButton text={actionText} fg={textColor} role="pane-action" onMouseDown={onActionMouseDown} />
      {(fullscreen || floating) && (
        <TerminalPaneButton
          text={closeText}
          fg={textColor}
          role={fullscreen ? "pane-restore" : "pane-close"}
          onMouseDown={onCornerMouseDown}
        />
      )}
      {framed && <Text fg={borderColor} selectable={false}>{"─┐"}</Text>}
      {terminalSettings.label}
    </Box>
  );
}

/** Desktop: the stack tab a press landed on, by the tab button it hit. */
function stackTabOfTarget(target: unknown): string | null {
  const element = target as { closest?: (selector: string) => { getAttribute(name: string): string | null } | null } | null;
  return element?.closest?.('[data-gloom-role="pane-stack-tabs"] [data-tab-value]')?.getAttribute("data-tab-value") ?? null;
}
