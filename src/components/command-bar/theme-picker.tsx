import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { t } from "../../i18n";
import { getThemeColors } from "../../theme/colors";
import { DEFAULT_INTERFACE_STYLE, previewInterfaceStyle } from "../../theme/interface-style";
import { GLOOM_FAMILY, themes as themeRegistry } from "../../theme/themes";
import type { InterfaceStyle } from "../../types/config";
import { Box, Span, Text, TextAttributes } from "../../ui";
import { displayWidth, truncateToDisplayWidth } from "../../utils/format";
import { ListView, type ListViewItem } from "../ui";
import { ClippedText } from "../ui/display";
import type { ListRowState } from "../ui/list-view";
import type { ListJump } from "./list/model";
import { useCommandBarPalette } from "./panel/palette";
import { ThemeCards } from "./theme-cards";
import {
  MATCH_SYSTEM_ID,
  matchStyles,
  matchThemeOptions,
  optionForTheme,
  preferredTheme,
  styleOfOption,
  styleOptionId,
  THEME_CARD_ROWS,
  themeCardColumns,
  themeRows,
  themeSteps,
  type ThemeOption,
} from "./theme-options";

const THEME_PREVIEW_DEBOUNCE_MS = 120;
/** The terminal's swatch: a word in the theme's text, a gain and a loss, on its background. */
const SWATCH_WIDTH = 8;
const SWATCH_GAP = 2;
/** Between a name and its config id. */
const ID_GAP = 2;
const CURRENT_LABEL = "current";
const FAMILY_DOTS = GLOOM_FAMILY.variants.length;

function rowName(option: ThemeOption, themeId: string): string {
  return option.variants ? themeRegistry[themeId]!.name : option.name;
}

const LONGEST_THEME_NAME = Math.max(...matchThemeOptions("").flatMap((option) => themeSteps([option]).map((id) => displayWidth(rowName(option, id)))));

interface ThemePickerScrollEvent {
  stopPropagation: () => void;
  preventDefault: () => void;
  scroll?: { direction?: string; delta?: number };
}

/** The app matching the system's dark and light looks, and the theme for each while it does. */
export interface MatchSystemState {
  on: boolean;
  dark: string;
  light: string;
}

interface ThemePickerProps {
  filter: string;
  committedThemeId: string;
  height: number;
  contentPadding: number;
  labelWidth: number;
  trailingWidth: number;
  queryDisplayWidth: number;
  nativePaneChrome: boolean;
  /** Null where nothing says what the system looks like, which leaves the row out. */
  matchSystem?: MatchSystemState | null;
  /** The chosen style; the desktop and web only. */
  committedStyle?: InterfaceStyle;
  onPreview: (themeId: string | null) => void;
  onCommit: (themeId: string) => void;
  /** `typed`: the style was named in the bar ("TH raised"), which finishes the command. Chosen beside the themes, it leaves them open to try in it. */
  onStyle?: (style: InterfaceStyle, typed: boolean) => void;
  onMatchSystem?: (on: boolean) => void;
}

export interface ThemePickerHandle {
  /** Up and down, a row at a time. */
  move: (delta: number) => boolean;
  /** Left and right: along the cards and through the colours of a theme that comes in several. */
  step: (delta: number) => boolean;
  /** Pages through the themes, or goes to the first or last one. */
  jump: (target: ListJump) => boolean;
  commit: () => boolean;
  cancelPreview: () => void;
}

export const ThemePicker = memo(forwardRef<ThemePickerHandle, ThemePickerProps>(function ThemePicker({
  filter,
  committedThemeId,
  height,
  contentPadding,
  labelWidth,
  trailingWidth,
  queryDisplayWidth,
  nativePaneChrome,
  matchSystem = null,
  committedStyle = DEFAULT_INTERFACE_STYLE,
  onPreview,
  onCommit,
  onStyle,
  onMatchSystem,
}: ThemePickerProps, ref) {
  const palette = useCommandBarPalette(nativePaneChrome);
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPreviewIdRef = useRef<string | null>(null);
  const normalizedFilter = filter.trim().toLowerCase();
  const options = useMemo(() => matchThemeOptions(normalizedFilter), [normalizedFilter]);
  const showsMatchSystem = matchSystem !== null && (!normalizedFilter || "match system".includes(normalizedFilter));
  const columns = nativePaneChrome ? themeCardColumns(queryDisplayWidth) : 1;
  const styles = useMemo(() => (nativePaneChrome && onStyle ? matchStyles(normalizedFilter) : []), [nativePaneChrome, normalizedFilter, onStyle]);
  const startId = preferredTheme(options, normalizedFilter, committedThemeId)
    ?? (styles[0] ? styleOptionId(styles.includes(committedStyle) ? committedStyle : styles[0]) : null)
    ?? (showsMatchSystem ? MATCH_SYSTEM_ID : null);
  const [selectedId, setSelectedId] = useState<string | null>(startId);
  // The colour a family's entry stands for: the one it was left on.
  const [familyId, setFamilyId] = useState(() => (
    GLOOM_FAMILY.variants.some(({ id }) => id === selectedId) ? selectedId! : GLOOM_FAMILY.variants[0]!.id
  ));
  const live = useRef({ options, selectedId, familyId, height, committedThemeId, matchSystem, showsMatchSystem, styles, committedStyle, columns, onPreview, onCommit, onStyle, onMatchSystem });
  live.current = { options, selectedId, familyId, height, committedThemeId, matchSystem, showsMatchSystem, styles, committedStyle, columns, onPreview, onCommit, onStyle, onMatchSystem };

  const cancelPreview = useCallback(() => {
    if (previewTimerRef.current) {
      clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    pendingPreviewIdRef.current = null;
  }, []);

  const requestPreview = useCallback((themeId: string) => {
    pendingPreviewIdRef.current = themeId;
    if (previewTimerRef.current) {
      clearTimeout(previewTimerRef.current);
    }
    previewTimerRef.current = setTimeout(() => {
      previewTimerRef.current = null;
      const nextThemeId = pendingPreviewIdRef.current;
      pendingPreviewIdRef.current = null;
      if (!nextThemeId) return;
      const { committedThemeId: committed, onPreview: preview } = live.current;
      const style = styleOfOption(nextThemeId);
      previewInterfaceStyle(style);
      preview(style || nextThemeId === committed || nextThemeId === MATCH_SYSTEM_ID ? null : nextThemeId);
    }, THEME_PREVIEW_DEBOUNCE_MS);
  }, []);

  const mark = useCallback((id: string) => {
    live.current.selectedId = id;
    setSelectedId(id);
    if (!GLOOM_FAMILY.variants.some((variant) => variant.id === id)) return;
    live.current.familyId = id;
    setFamilyId(id);
  }, []);

  const goTo = useCallback((id: string | undefined): boolean => {
    if (!id || id === live.current.selectedId) return false;
    mark(id);
    requestPreview(id);
    return true;
  }, [mark, requestPreview]);

  /** A family's entry goes to the colour it stands for, the styles to the chosen one. */
  const enter = useCallback((optionId: string | undefined): boolean => {
    const { options: shown, familyId: family, committedStyle: style, styles: offered } = live.current;
    if (styleOfOption(optionId)) return goTo(offered.includes(style) ? styleOptionId(style) : optionId);
    const option = optionId ? optionForTheme(shown, optionId) : undefined;
    return goTo(option?.variants ? family : optionId);
  }, [goTo]);

  const move = useCallback((delta: number): boolean => {
    const { options: shown, selectedId: from, columns: across, showsMatchSystem: system, styles: offered } = live.current;
    const rows = themeRows(shown, across, system, offered);
    if (rows.length === 0 || delta === 0) return false;
    const fromOption = from ? optionForTheme(shown, from)?.id ?? from : "";
    const rowIndex = Math.max(0, rows.findIndex((row) => row.includes(fromOption)));
    const next = rows[Math.max(0, Math.min(rows.length - 1, rowIndex + delta))]!;
    return enter(next[Math.min(next.length - 1, Math.max(0, rows[rowIndex]!.indexOf(fromOption)))]);
  }, [enter]);

  const step = useCallback((delta: number): boolean => {
    const { options: shown, selectedId: from, columns: across, showsMatchSystem: system, styles: offered } = live.current;
    // In a plain list only a family has something beside it.
    const family = from ? optionForTheme(shown, from) : undefined;
    const steps = across > 1 ? [...offered.map(styleOptionId), ...(system ? [MATCH_SYSTEM_ID] : []), ...themeSteps(shown)] : family?.variants ? themeSteps([family]) : [];
    if (steps.length === 0) return false;
    goTo(steps[Math.max(0, Math.min(steps.length - 1, steps.indexOf(from ?? "") + delta))]);
    return true;
  }, [goTo]);

  const jump = useCallback((target: ListJump): boolean => {
    const { options: shown, height: rowsShown, columns: across } = live.current;
    const steps = themeSteps(shown);
    // A page is the height less the row being left.
    const page = Math.max(1, Math.floor(rowsShown / (across > 1 ? THEME_CARD_ROWS : 1)) - 1);
    switch (target) {
      case "first": return goTo(steps[0]);
      case "last": return goTo(steps.at(-1));
      case "page-up": return move(-page);
      case "page-down": return move(page);
    }
  }, [goTo, move]);

  const pick = useCallback((id: string | null): boolean => {
    if (!id) return false;
    mark(id);
    cancelPreview();
    const style = styleOfOption(id);
    if (style) {
      previewInterfaceStyle(null);
      live.current.onStyle?.(style, live.current.options.length === 0);
    } else if (id === MATCH_SYSTEM_ID) live.current.onMatchSystem?.(!live.current.matchSystem?.on);
    else live.current.onCommit(id);
    return true;
  }, [cancelPreview, mark]);

  const commit = useCallback((): boolean => pick(live.current.selectedId), [pick]);

  useImperativeHandle(ref, () => ({
    move,
    step,
    jump,
    commit,
    cancelPreview,
  }), [cancelPreview, commit, jump, move, step]);

  useEffect(() => {
    if (startId) mark(startId);
    else setSelectedId(null);
  }, [committedThemeId, mark, normalizedFilter, startId]);

  useEffect(() => () => {
    cancelPreview();
    previewInterfaceStyle(null);
  }, [cancelPreview]);

  const handleScroll = useCallback((event: ThemePickerScrollEvent) => {
    event.stopPropagation();
    event.preventDefault();
    const delta = Math.max(1, Math.round(event.scroll?.delta ?? 1));
    const direction = event.scroll?.direction;
    if (direction === "down" || direction === "right") {
      move(delta);
    } else if (direction === "up" || direction === "left") {
      move(-delta);
    }
  }, [move]);

  const rows = useMemo(() => themeRows(options, 1, showsMatchSystem).map(([id]) => {
    const option = id === MATCH_SYSTEM_ID ? null : optionForTheme(options, id!)!;
    return { option, themeId: option?.variants ? familyId : id! };
  }), [familyId, options, showsMatchSystem]);
  const items = useMemo<ListViewItem[]>(() => rows.map(({ option, themeId }) => {
    const current = themeId === committedThemeId;
    return {
      id: themeId,
      label: option ? rowName(option, themeId) : t("Match system"),
      detail: current ? CURRENT_LABEL : "",
      category: "Themes",
      kind: "theme",
      right: current ? CURRENT_LABEL : "",
      current,
    };
  }), [committedThemeId, rows]);

  if (nativePaneChrome) {
    return (
      <ThemeCards
        options={options}
        committedThemeId={committedThemeId}
        selectedId={selectedId}
        familyId={familyId}
        height={height}
        columns={columns}
        styles={styles}
        committedStyle={committedStyle}
        matchSystem={showsMatchSystem ? matchSystem : null}
        onPick={pick}
        onPreview={goTo}
      />
    );
  }

  const selectedIndex = rows.findIndex(({ themeId }) => themeId === selectedId);
  const rowWidth = Math.max(1, labelWidth + trailingWidth - SWATCH_WIDTH - SWATCH_GAP);
  const renderRow = (item: ListViewItem, state: ListRowState, index: number) => {
    const { option, themeId } = rows[index]!;
    const subtle = state.selected ? palette.selectedText : palette.subtle;
    const ink = state.selected ? palette.selectedText : palette.text;
    if (!option) {
      return (
        <Box flexDirection="row" height={1} paddingX={contentPadding} width="100%">
          <Text fg={ink}>{item.label}</Text>
          <Box flexGrow={1} />
          <Text fg={subtle}>{matchSystem?.on ? t("on") : t("off")}</Text>
        </Box>
      );
    }
    const theme = getThemeColors(themeId);
    const name = Math.min(LONGEST_THEME_NAME, rowWidth);
    const currentWidth = item.current ? displayWidth(CURRENT_LABEL) + 1 : 0;
    // What follows the name: a family's colours, else the id `config set theme` and the docs use.
    const after = option.variants ? FAMILY_DOTS * 2 - 1 : displayWidth(themeId);
    const showsAfter = rowWidth - name - ID_GAP - currentWidth >= after;
    return (
      <Box flexDirection="row" height={1} paddingX={contentPadding} width="100%">
        <Box width={SWATCH_WIDTH} backgroundColor={theme.bg}>
          <Text>
            <Span fg={theme.textBright}>{" Aa "}</Span>
            <Span fg={theme.marketUp}>{"▲"}</Span>
            <Span fg={theme.marketDown}>{"▼"}</Span>
            <Span fg={theme.borderFocused}>{"━ "}</Span>
          </Text>
        </Box>
        <Box width={SWATCH_GAP} />
        <Box width={name}>
          <ClippedText fg={ink} attributes={item.current ? TextAttributes.BOLD : undefined} text={item.label} width={name} />
        </Box>
        {showsAfter ? (
          <Box paddingLeft={ID_GAP}>
            {option.variants ? (
              <Text>
                {option.variants.map((variant, position) => (
                  <Span key={variant.id} fg={variant.hue}>{`${variant.id === themeId ? "●" : "○"}${position < FAMILY_DOTS - 1 ? " " : ""}`}</Span>
                ))}
              </Text>
            ) : <Text fg={subtle}>{themeId}</Text>}
          </Box>
        ) : null}
        <Box flexGrow={1} />
        {item.current && rowWidth - name >= currentWidth ? (
          <Box width={currentWidth} flexShrink={0}>
            <Text fg={subtle}>{CURRENT_LABEL}</Text>
          </Box>
        ) : null}
      </Box>
    );
  };

  return (
    <ListView
      items={items}
      selectedIndex={selectedIndex}
      height={height}
      scrollable
      rowGap={0}
      rowHeight={1}
      surface="plain"
      bgColor={palette.bg}
      selectedBgColor={palette.selectedBg}
      // A row of the command bar's list: the chosen one is filled, as the command bar's own rows are.
      selection="fill"
      hoverBgColor={palette.hoverBg}
      emptyMessage={truncateToDisplayWidth(t("No themes match"), queryDisplayWidth)}
      showSelectedDescription={false}
      onSelect={(index) => { goTo(rows[index]?.themeId); }}
      onActivate={(_item, index) => { pick(rows[index]?.themeId ?? null); }}
      onMouseScroll={handleScroll}
      renderRow={renderRow}
      remoteLabel="Theme picker"
      remoteScope="command-bar"
      remoteItemKind="theme"
      remoteItemCategory="Themes"
      remoteMetadata={{
        surface: "theme-picker",
        filter: normalizedFilter,
      }}
    />
  );
}));
