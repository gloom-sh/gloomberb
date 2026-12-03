/**
 * A team's private names: companies and funds with no ticker (a portfolio
 * company, a fund, a target), each with the other names it goes by and the
 * listed companies it is compared with. Kept in the team's plugin state, one
 * key a name, where the server reads them for the team's feed and its
 * morning brief. The limits here are the server's.
 */
export const TEAM_NAMES_PLUGIN_ID = "private-names";

const NAME_MAX_LENGTH = 80;
const MAX_ALIASES = 8;
const MAX_NAME_COMPS = 12;
const COMP_SHAPE = /^[A-Z0-9][A-Z0-9.-]{0,11}(:[A-Z0-9]{1,10})?$/;

export interface TeamPrivateName {
  key: string;
  name: string;
  aliases: string[];
  /** Listed comparables, as typed in the terminal: NVDA, 0700:HKEX. */
  comps: string[];
}

/** What the form holds while a name is typed: the lists as one line each. */
export interface TeamNameDraft {
  /** The key of the name being changed; null for a new one. */
  key: string | null;
  name: string;
  aliases: string;
  comps: string;
}

export function emptyTeamNameDraft(): TeamNameDraft {
  return { key: null, name: "", aliases: "", comps: "" };
}

export function draftFromTeamName(entry: TeamPrivateName): TeamNameDraft {
  return { key: entry.key, name: entry.name, aliases: entry.aliases.join(", "), comps: entry.comps.join(", ") };
}

function clean(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed && trimmed.length <= NAME_MAX_LENGTH ? trimmed : null;
}

/** A stored value as a private name, or null when it is not one. */
export function parseTeamPrivateName(key: string, value: unknown): TeamPrivateName | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const name = clean(record.name);
  if (!name) return null;
  const list = (entry: unknown): unknown[] => (Array.isArray(entry) ? entry : []);
  const aliases = [...new Set(
    list(record.aliases).map(clean).filter((alias): alias is string => !!alias && alias !== name),
  )].slice(0, MAX_ALIASES);
  const comps = [...new Set(
    list(record.comps)
      .map((comp) => (typeof comp === "string" ? comp.trim().toUpperCase() : ""))
      .filter((comp) => COMP_SHAPE.test(comp)),
  )].slice(0, MAX_NAME_COMPS);
  return { key, name, aliases, comps };
}

/** A typed line of names or tickers, split where a person would: commas, semicolons, new lines. */
function splitLine(text: string): string[] {
  return text.split(/[,;\n]+/).map((part) => part.replace(/\s+/g, " ").trim()).filter(Boolean);
}

/** The comps a line of tickers names, and what in it is no ticker. Spaces separate tickers too. */
function parseNameComps(text: string): { comps: string[]; rejected: string[] } {
  const comps: string[] = [];
  const rejected: string[] = [];
  for (const part of splitLine(text).flatMap((entry) => entry.split(" "))) {
    const comp = part.replace(/^\$/, "").toUpperCase();
    if (!COMP_SHAPE.test(comp)) rejected.push(part);
    else if (!comps.includes(comp)) comps.push(comp);
  }
  return { comps, rejected };
}

/** What a draft saves as: the value the server reads. */
export function teamNameValue(draft: TeamNameDraft): { name: string; aliases: string[]; comps: string[] } {
  const name = draft.name.replace(/\s+/g, " ").trim();
  return {
    name,
    aliases: [...new Set(splitLine(draft.aliases).filter((alias) => alias !== name))],
    comps: parseNameComps(draft.comps).comps,
  };
}

/** Why a draft cannot be saved yet, or null when it can. */
export function teamNameProblem(draft: TeamNameDraft, existing: readonly TeamPrivateName[]): string | null {
  const value = teamNameValue(draft);
  if (!value.name) return "Give it a name.";
  if (value.name.length > NAME_MAX_LENGTH) return `Names are at most ${NAME_MAX_LENGTH} characters.`;
  const taken = existing.some((entry) => entry.key !== draft.key && entry.name.toLowerCase() === value.name.toLowerCase());
  if (taken) return `${value.name} is already on the list.`;
  if (value.aliases.length > MAX_ALIASES) return `Up to ${MAX_ALIASES} other names.`;
  const long = value.aliases.find((alias) => alias.length > NAME_MAX_LENGTH);
  if (long) return `Other names are at most ${NAME_MAX_LENGTH} characters.`;
  const { comps, rejected } = parseNameComps(draft.comps);
  if (rejected.length > 0) return `Not a ticker: ${rejected.slice(0, 3).join(", ")}.`;
  if (comps.length > MAX_NAME_COMPS) return `Up to ${MAX_NAME_COMPS} comps.`;
  return null;
}

/** The key a new name is kept under: its name in lower case and dashes, numbered when taken. */
export function teamNameKey(name: string, taken: readonly string[]): string {
  const base = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "") || "name";
  if (!taken.includes(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

/** Names in the order a person reads a list: by name, whatever the keys are. */
export function sortTeamNames(names: readonly TeamPrivateName[]): TeamPrivateName[] {
  return [...names].sort((a, b) => a.name.localeCompare(b.name));
}
