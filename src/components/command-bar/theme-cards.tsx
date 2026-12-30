import { useEffect, useMemo, useRef } from "react";
import { t } from "../../i18n";
import { useRemoteUiNode } from "../../remote/semantic-tree";
import { getThemeColors } from "../../theme/colors";
import { themes as themeRegistry, type ThemeAppearance } from "../../theme/themes";
import type { InterfaceStyle } from "../../types/config";
import { Box, ScrollBox, Span, Text, TextAttributes, type BoxRenderable, type ScrollBoxRenderable } from "../../ui";
import { Icon } from "../ui";
import { NATIVE_CLIP_STYLE } from "../ui/clip-style";
import { afterLayout, revealInScrollBox } from "../ui/reveal-in-scroll-box";
import { useCommandBarPalette } from "./panel/palette";
import {
  MATCH_SYSTEM_ID,
  optionForTheme,
  THEME_CARD_GAP_ROWS,
  THEME_CARD_ROWS,
  THEME_HEADING_ROWS,
  styleOfOption,
  styleOptionId,
  themeSteps,
  type ThemeOption,
} from "./theme-options";

const rows = (count: number) => `calc(var(--cell-h) * ${count})`;
const SECTION_LABEL: Record<ThemeAppearance, string> = { dark: "Dark themes", light: "Light themes" };
const STYLE_LABEL: Record<InterfaceStyle, string> = { flat: "Flat", raised: "Raised" };
/** A small invented day, so a card shows its accent the way a chart would. */
const SPARK = "0,11 5,9 10,10 15,6 20,7 25,3 30,5 36,1";

interface ThemeCardsProps {
  options: readonly ThemeOption[];
  committedThemeId: string;
  /** The theme or row the keyboard is on. */
  selectedId: string | null;
  /** The colour a family's card shows when it is not chosen. */
  familyId: string;
  height: number;
  /** Cards side by side. */
  columns: number;
  /** The styles on offer, and the chosen one. */
  styles: readonly InterfaceStyle[];
  committedStyle: InterfaceStyle;
  /** Null where nothing says what the system looks like. */
  matchSystem: { on: boolean; dark: string; light: string } | null;
  onPick: (id: string) => void;
  onPreview: (id: string) => void;
}

function HueDots({ option, themeId, onPick }: { option: ThemeOption; themeId: string; onPick: (id: string) => void }) {
  return (
    <Box flexDirection="row" alignItems="center" style={{ gap: 5 }}>
      {option.variants!.map((variant) => (
        <Box
          key={variant.id}
          role="radio"
          aria-label={themeRegistry[variant.id]!.name}
          aria-checked={variant.id === themeId}
          data-gloom-interactive="true"
          onMouseDown={(event: { stopPropagation?: () => void; preventDefault?: () => void }) => {
            event.stopPropagation?.();
            event.preventDefault?.();
            onPick(variant.id);
          }}
          style={{
            width: 11,
            height: 11,
            borderRadius: "var(--gloom-radius-full)",
            backgroundColor: variant.hue,
            boxShadow: variant.id === themeId ? `0 0 0 1.5px #000000, 0 0 0 3px ${variant.hue}` : undefined,
          }}
        />
      ))}
    </Box>
  );
}

function ThemeCard({ option, themeId, current, selected, accent, onPick, nodeRef }: {
  option: ThemeOption;
  themeId: string;
  current: boolean;
  selected: boolean;
  accent: string;
  onPick: (id: string) => void;
  nodeRef?: (node: BoxRenderable | null) => void;
}) {
  const colors = getThemeColors(themeId);
  const name = themeRegistry[themeId]!.name;
  return (
    <Box
      ref={nodeRef}
      flexDirection="column"
      justifyContent="center"
      role="option"
      aria-label={name}
      aria-selected={selected}
      data-gloom-role="theme-card"
      data-gloom-interactive="true"
      onMouseDown={(event: { preventDefault?: () => void }) => {
        event.preventDefault?.();
        onPick(themeId);
      }}
      style={{
        height: rows(THEME_CARD_ROWS),
        minWidth: 0,
        paddingInline: "var(--gloom-space-sm)",
        borderRadius: "var(--gloom-radius-md)",
        border: `1px solid ${selected ? accent : colors.border}`,
        boxShadow: selected ? `0 0 0 1px ${accent}` : undefined,
        backgroundColor: colors.bg,
      }}
    >
      <Box flexDirection="row" alignItems="center" style={{ gap: 6 }}>
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} style={{ ...NATIVE_CLIP_STYLE, flex: "1 1 auto" }}>{name}</Text>
        {current ? <Text fg={colors.borderFocused} title={t("current")}><Icon name="check" /></Text> : null}
      </Box>
      <Box flexDirection="row" alignItems="center" style={{ gap: 8, height: rows(1) }}>
        {option.variants ? <HueDots option={option} themeId={themeId} onPick={onPick} /> : <>
          <Text style={{ ...NATIVE_CLIP_STYLE, flex: "1 1 auto" }}>
            <Span fg={colors.marketUp}>+1.2% </Span>
            <Span fg={colors.marketDown}>-0.4%</Span>
          </Text>
          <svg width="36" height="12" viewBox="0 0 36 12" aria-hidden="true" style={{ flexShrink: 0 }}>
            <polyline points={SPARK} fill="none" stroke={colors.borderFocused} strokeWidth="1.25" strokeLinejoin="round" />
          </svg>
        </>}
      </Box>
    </Box>
  );
}

/** Flat or Raised, apart from the colours under it: one switch, the chosen side sunk. */
function StyleRow({ styles, committedStyle, selectedId, onPick }: Pick<ThemeCardsProps, "styles" | "committedStyle" | "selectedId" | "onPick">) {
  const palette = useCommandBarPalette(true);
  return (
    <Box
      flexDirection="row"
      alignItems="center"
      style={{
        gap: 8,
        height: rows(THEME_HEADING_ROWS),
        marginTop: 2,
        marginBottom: rows(THEME_CARD_GAP_ROWS),
        paddingInline: "var(--gloom-space-sm)",
      }}
    >
      <Text fg={palette.text} style={{ flex: "1 1 auto" }}>{t("Style")}</Text>
      <Box role="radiogroup" aria-label={t("Style")} data-gloom-role="style-switch" flexDirection="row" alignItems="center">
        {styles.map((style) => {
          const chosen = style === committedStyle;
          const selected = selectedId === styleOptionId(style);
          return (
            <Box
              key={style}
              role="radio"
              aria-checked={chosen}
              data-active={chosen}
              data-gloom-interactive="true"
              onMouseDown={(event: { preventDefault?: () => void }) => {
                event.preventDefault?.();
                onPick(styleOptionId(style));
              }}
              alignItems="center"
              flexDirection="row"
              style={{
                height: rows(1.2),
                paddingInline: "var(--gloom-space-md)",
                borderRadius: "var(--gloom-radius-sm)",
                boxShadow: selected ? `0 0 0 1px ${palette.borderFocused}` : undefined,
              }}
            >
              <Text style={{ color: "inherit" }}>{t(STYLE_LABEL[style])}</Text>
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}

/** The desktop's and the web's themes as cards in their own colours, as many to a row as fit, under the style. */
export function ThemeCards({ options, committedThemeId, selectedId, familyId, height, columns, styles, committedStyle, matchSystem, onPick, onPreview }: ThemeCardsProps) {
  const palette = useCommandBarPalette(true);
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const selectedRef = useRef<BoxRenderable | null>(null);
  const ids = useMemo(() => themeSteps(options), [options]);
  const selectedOption = selectedId ? optionForTheme(options, selectedId) : undefined;

  // The first card brings its heading along.
  useEffect(() => afterLayout(() => {
    if (selectedId === ids[0] || selectedId === MATCH_SYSTEM_ID || styleOfOption(selectedId)) scrollRef.current?.scrollTo(0);
    else revealInScrollBox(scrollRef.current, selectedRef.current);
  }), [height, ids, selectedId]);

  const at = (input: unknown) => {
    const record = input as { index?: unknown; id?: unknown } | null;
    return typeof record?.id === "string" ? record.id : typeof record?.index === "number" ? ids[record.index] : undefined;
  };
  useRemoteUiNode({
    role: "list",
    label: "Theme picker",
    actions: {
      select: (input) => { const id = at(input); if (id && ids.includes(id)) onPreview(id); },
      activate: (input) => { const id = at(input); if (id && (ids.includes(id) || styleOfOption(id))) onPick(id); },
    },
    metadata: {
      surface: "theme-picker",
      scope: "command-bar",
      selectedIndex: selectedId ? ids.indexOf(selectedId) : -1,
      style: committedStyle,
      styles: styles.map(styleOptionId),
      items: ids.map((id, index) => ({
        index, id, label: themeRegistry[id]!.name, category: "Themes", kind: "theme", current: id === committedThemeId,
      })),
    },
  });

  if (options.length === 0 && !matchSystem && styles.length === 0) return <Text fg={palette.subtle}>{t("No themes match")}</Text>;

  const matchSelected = selectedId === MATCH_SYSTEM_ID;
  return (
    <ScrollBox ref={scrollRef} height={height} scrollY focusable={false} style={{ border: "none", padding: 0, backgroundColor: "transparent" }}>
      {/* The ring of a chosen card stands two pixels out of it. */}
      <Box flexDirection="column" role="listbox" aria-label="Theme picker" style={{ paddingInline: 2 }}>
        {styles.length > 0 ? <StyleRow styles={styles} committedStyle={committedStyle} selectedId={selectedId} onPick={onPick} /> : null}
        {matchSystem ? (
          <Box
            ref={matchSelected ? selectedRef : undefined}
            flexDirection="row"
            alignItems="center"
            role="option"
            aria-selected={matchSelected}
            data-gloom-interactive="true"
            onMouseDown={(event: { preventDefault?: () => void }) => {
              event.preventDefault?.();
              onPick(MATCH_SYSTEM_ID);
            }}
            style={{
              gap: 8,
              height: rows(THEME_HEADING_ROWS),
              marginTop: 2,
              marginBottom: rows(THEME_CARD_GAP_ROWS),
              paddingInline: "var(--gloom-space-sm)",
              borderRadius: "var(--gloom-radius-md)",
              backgroundColor: matchSelected ? palette.selectedBg : undefined,
            }}
          >
            <Text fg={matchSelected ? palette.selectedText : palette.text}>{t("Match system")}</Text>
            <Text fg={matchSelected ? palette.selectedText : palette.subtle} style={{ ...NATIVE_CLIP_STYLE, flex: "1 1 auto", textAlign: "right" }}>
              {matchSystem.on ? [matchSystem.dark, matchSystem.light].map((id) => themeRegistry[id]?.name ?? id).join(" / ") : t("off")}
            </Text>
          </Box>
        ) : null}
        {(["dark", "light"] as const).map((appearance) => {
          const section = options.filter((option) => option.appearance === appearance);
          if (section.length === 0) return null;
          return (
            <Box key={appearance} flexDirection="column">
              <Box alignItems="center" flexDirection="row" style={{ height: rows(THEME_HEADING_ROWS) }}>
                <Text fg={palette.heading} attributes={TextAttributes.BOLD}>{t(SECTION_LABEL[appearance])}</Text>
              </Box>
              <Box style={{
                display: "grid",
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                gap: rows(THEME_CARD_GAP_ROWS),
                paddingBottom: rows(THEME_CARD_GAP_ROWS),
              }}>
                {section.map((option) => {
                  const selected = option === selectedOption;
                  const themeId = option.variants ? (selected ? selectedId! : familyId) : option.id;
                  return (
                    <ThemeCard
                      key={option.id}
                      option={option}
                      themeId={themeId}
                      current={themeId === committedThemeId}
                      selected={selected}
                      accent={palette.borderFocused}
                      onPick={onPick}
                      nodeRef={selected ? (node) => { selectedRef.current = node; } : undefined}
                    />
                  );
                })}
              </Box>
            </Box>
          );
        })}
      </Box>
    </ScrollBox>
  );
}
