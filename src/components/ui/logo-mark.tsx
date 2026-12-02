import type { CSSProperties } from "react";
import { Box, ImageSurface, Text, TextAttributes, useUiCapabilities } from "../../ui";
import { useThemeColors } from "../../theme/theme-context";

/**
 * `row`: beside a label in one row (a table cell's `leading`, a list row).
 * `lead`: the art of a two-line list row; it fills the square `ListRowLines`
 * sizes to the two lines beside it.
 */
type LogoMarkSize = "row" | "lead";

const TILE: Record<LogoMarkSize, { side: string; radius: string; type: string }> = {
  // A pixel above and below in its row, as a chip.
  row: { side: "calc(var(--cell-h) - 2px)", radius: "var(--gloom-radius-sm)", type: "var(--gloom-type-caption)" },
  lead: { side: "100%", radius: "var(--gloom-radius-md)", type: "var(--gloom-type-ui)" },
};

// Sized by its capital and baseline, so flex centring puts the letter in the
// middle of the tile whatever the font's ascent and descent (as chrome text).
const LETTER_STYLE: Record<LogoMarkSize, CSSProperties> = {
  row: { fontSize: TILE.row.type, lineHeight: 1, textBox: "trim-both cap alphabetic" } as CSSProperties,
  lead: { fontSize: TILE.lead.type, lineHeight: 1, textBox: "trim-both cap alphabetic" } as CSSProperties,
};

function initialOf(name: string): string {
  const letter = [...name.trim()].find((character) => /[\p{L}\p{N}]/u.test(character));
  return letter ? letter.toLocaleUpperCase() : "?";
}

/**
 * The letter a logo tile shows while its logo loads and when there is none,
 * for every tile: a `LogoMark`, the research pane's header logo, the company
 * picker's. `name` is what the tile stands for, and its first letter or digit
 * is drawn.
 *
 * Drawn, never written: the letter is the element's generated content
 * (styles.css, `logo-initial`), so it is in none of the page's text. A tile
 * stands beside the name it stands for, and as text its letter was read as
 * the start of that name by everything that reads the page: a capture's rows
 * (`A Apimeds Pharmaceuticals`) and Ask Gloom's reading of a pane.
 *
 * Its size goes by the tile's height in rows: up to one row the `row` tile's
 * letter, taller the `lead` tile's. So an initial is one size on tiles of one
 * height wherever it is drawn, and that size is a step of the type scale: one
 * worked out from the tile's pixels lands between the steps (13px on a 32px
 * tile). The desktop and the web only, as the tiles are.
 */
export function LogoInitial({ name, tileRows, fg }: { name: string; tileRows: number; fg: string }) {
  return (
    <Text
      fg={fg}
      attributes={TextAttributes.BOLD}
      aria-hidden="true"
      data-gloom-role="logo-initial"
      data-gloom-initial={initialOf(name)}
      style={LETTER_STYLE[tileRows > 1 ? "lead" : "row"]}
    />
  );
}

export interface LogoMarkProps {
  /** The logo, an image URL; without one, while it loads and when it fails to load, the tile shows `name`'s initial. */
  src?: string | null;
  /** What the logo stands for, such as a broker. Only its initial is drawn; the label beside it names it. */
  name: string;
  size?: LogoMarkSize;
  /**
   * Draws the logo on a white plate once it has loaded, never behind the
   * initial. Company and coin logos are made for a light page: a black mark
   * on a clear field (XRP's) would vanish on a dark theme, while a logo that
   * fills its square covers the plate.
   */
  plate?: boolean;
}

/** The page logos are drawn for, in every theme. */
const LOGO_PLATE = "#ffffff";

/**
 * A logo in a square tile, for lists of brokers and the accounts they hold, on
 * the desktop and the web. Decoration: hidden from assistive technology, so
 * the label beside it stays the name. The terminal draws nothing.
 */
export function LogoMark({ src, name, size = "row", plate = false }: LogoMarkProps) {
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const colors = useThemeColors();
  if (!desktop) return null;
  const tile = TILE[size];
  return (
    <ImageSurface
      src={src ?? undefined}
      alt=""
      objectFit="cover"
      fallbackWhileLoading
      imageBackground={plate ? LOGO_PLATE : undefined}
      aria-hidden="true"
      data-gloom-role="logo-mark"
      style={{ width: tile.side, height: tile.side, flexShrink: 0, borderRadius: tile.radius }}
    >
      <Box width="100%" height="100%" alignItems="center" justifyContent="center" backgroundColor={colors.border}>
        <LogoInitial name={name} tileRows={size === "lead" ? 2 : 1} fg={colors.textBright} />
      </Box>
    </ImageSurface>
  );
}
