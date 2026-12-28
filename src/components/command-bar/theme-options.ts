import { getThemeIds, PHOSPHOR_FAMILY, themeAppearance, themes as themeRegistry, resolveThemeId, type ThemeAppearance, type ThemeFamily } from "../../theme/themes";

/** The picker's row that has the app match the system, beside the theme ids. */
export const MATCH_SYSTEM_ID = "match-system";

export interface ThemeOption {
  /** The theme's id; a family's first colour. */
  id: string;
  name: string;
  appearance: ThemeAppearance;
  /** The colours a family comes in, chosen inside its one entry. */
  variants: ThemeFamily["variants"] | null;
}

const FAMILY_IDS: ReadonlySet<string> = new Set(PHOSPHOR_FAMILY.variants.map(({ id }) => id));

/** The family of the default first, then every theme by name. */
const THEME_OPTIONS: readonly ThemeOption[] = [
  {
    id: PHOSPHOR_FAMILY.variants[0]!.id,
    name: PHOSPHOR_FAMILY.name,
    appearance: "dark" as const,
    variants: PHOSPHOR_FAMILY.variants,
  },
  ...getThemeIds()
    .filter((id) => !FAMILY_IDS.has(id))
    .map((id) => ({ id, name: themeRegistry[id]!.name, appearance: themeAppearance(id), variants: null }))
    .sort((a, b) => a.name.localeCompare(b.name)),
];

function optionIds(option: ThemeOption): string[] {
  return option.variants ? option.variants.map(({ id }) => id) : [option.id];
}

function matchesFilter(id: string, filter: string): boolean {
  return id.includes(filter) || themeRegistry[id]!.name.toLowerCase().includes(filter);
}

/** The themes a filter leaves, dark ones first. "dark" and "light" keep the themes of that look. */
export function matchThemeOptions(filter: string): ThemeOption[] {
  const normalized = filter.trim().toLowerCase();
  const matching = !normalized ? THEME_OPTIONS : THEME_OPTIONS.filter((option) => (
    option.appearance === normalized
    || option.name.toLowerCase().includes(normalized)
    || optionIds(option).some((id) => matchesFilter(id, normalized))
  ));
  return [...matching.filter(({ appearance }) => appearance === "dark"), ...matching.filter(({ appearance }) => appearance === "light")];
}

/** Every theme the options hold in the order Left and Right walk them, a family's colours one after the other. */
export function themeSteps(options: readonly ThemeOption[]): string[] {
  return options.flatMap(optionIds);
}

export function optionForTheme(options: readonly ThemeOption[], themeId: string): ThemeOption | undefined {
  return options.find((option) => optionIds(option).includes(themeId));
}

/** The theme to start on: the one the filter names, else its first match in a family, else the current one. */
export function preferredTheme(options: readonly ThemeOption[], filter: string, committedThemeId: string): string | null {
  const ids = themeSteps(options);
  const normalized = filter.trim().toLowerCase();
  if (normalized) {
    // "TH nord" means Nord even while Nord Light is the current theme.
    const named = resolveThemeId(normalized);
    if (named.ok && ids.includes(named.id)) return named.id;
  }
  if (ids.includes(committedThemeId) && (!normalized || matchesFilter(committedThemeId, normalized))) return committedThemeId;
  return (normalized ? ids.find((id) => matchesFilter(id, normalized)) : undefined) ?? ids[0] ?? null;
}

/** The picker's rows as laid out: how many themes sit side by side, and where the dark ones end. */
export function themeRows(options: readonly ThemeOption[], columns: number, matchSystem: boolean): string[][] {
  const rows: string[][] = matchSystem ? [[MATCH_SYSTEM_ID]] : [];
  for (const appearance of ["dark", "light"] as const) {
    const section = options.filter((option) => option.appearance === appearance);
    for (let index = 0; index < section.length; index += columns) {
      rows.push(section.slice(index, index + columns).map(({ id }) => id));
    }
  }
  return rows;
}

/** Themes side by side on the desktop. */
export const THEME_CARD_COLUMNS = 2;
/** Heights of the desktop's cards in text rows, which the sheet is sized by. */
export const THEME_CARD_ROWS = 2.5;
export const THEME_CARD_GAP_ROWS = 0.4;
export const THEME_HEADING_ROWS = 1.6;

/** Text rows the desktop's picker takes when nothing scrolls. */
export function themeCardsHeightRows(filter: string, matchSystem: boolean): number {
  const options = matchThemeOptions(filter);
  if (options.length === 0) return 1;
  const cardRows = themeRows(options, THEME_CARD_COLUMNS, false).length;
  const sections = new Set(options.map(({ appearance }) => appearance)).size;
  return Math.ceil(
    (matchSystem ? THEME_HEADING_ROWS + THEME_CARD_GAP_ROWS : 0)
    + sections * THEME_HEADING_ROWS
    + cardRows * (THEME_CARD_ROWS + THEME_CARD_GAP_ROWS),
  );
}
