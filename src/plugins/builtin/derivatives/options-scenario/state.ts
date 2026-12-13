import { scenarioControlsFromSettings } from "./client";
import { expiryIsoDate, readOptionExpiration } from "../../../../utils/option-expiry";
import { buildScenario, optionExpirationClose, parseLegs, parseScenarioNumber, validatePosition, validateScenarioInputs,
  type ScenarioLeg, type ScenarioControls, type ScenarioPosition } from "./model";
import { errorMessage } from "../../../../utils/errors";

/** A VIX position names its own expiry, even when the picker still holds a previous selection. */
export function scenarioVixExpiration(settings: Record<string, unknown>, position?: ScenarioPosition | null): number | null {
  if (position) return position.legs[0]?.expiration ?? null;
  try {
    if (typeof settings.seedLeg === "string") return readOptionExpiration(JSON.parse(settings.seedLeg)?.expiration);
    if (settings.seedPosition) return readOptionExpiration((settings.seedPosition as ScenarioPosition).legs?.[0]?.expiration);
    if (typeof settings.legs === "string" && settings.legs.trim()) return parseLegs(settings.legs)[0]!.expiration;
  } catch {
    // The seed reader reports malformed settings. Do not throw during render.
  }
  return null;
}

/** Validate the complete edit before committing it to pane state. */
export function withScenarioLeg(current: ScenarioPosition, leg: ScenarioLeg): ScenarioPosition {
  const legs = current.legs.some((entry) => entry.id === leg.id)
    ? current.legs.map((entry) => entry.id === leg.id ? leg : entry) : [...current.legs, leg];
  // Older saved positions predate futureExpiry. Never roll their saved price to another month.
  const futureExpiry = current.symbol === "^VIX" && current.legs.length
    ? current.futureExpiry ?? expiryIsoDate(current.legs[0]!.expiration) : current.futureExpiry;
  const next = { ...current, legs, ...(futureExpiry ? { futureExpiry } : {}) };
  const problem = validatePosition(next);
  if (problem) throw new Error(problem);
  return next;
}

export interface ScenarioInputFields {
  spot: string;
  rate: string;
  dividendYield: string;
  currency: string;
  asOf: string;
  spotRange: string;
}

/** Use the CLI's percentage units and strict UTC date parser for interactive input too. */
export function parseScenarioInputFields(
  position: ScenarioPosition, fields: ScenarioInputFields, controls: ScenarioControls | null,
): { position: ScenarioPosition; controls: ScenarioControls } {
  // These are required form fields even though their CLI flags are optional.
  const spotRange = parseScenarioNumber(fields.spotRange, "Spot range");
  if (!fields.asOf.trim()) throw new Error("Enter a valuation timestamp.");
  const origin = scenarioControlsFromSettings({ date: fields.asOf, spotRange }, position);
  const next: ScenarioPosition = { ...position, spot: parseScenarioNumber(fields.spot, "Spot"),
    rate: parseScenarioNumber(fields.rate, "Rate") / 100,
    dividendYield: parseScenarioNumber(fields.dividendYield, "Dividend yield") / 100,
    currency: fields.currency.trim().toUpperCase(), asOf: origin.date };
  const problem = validateScenarioInputs(next);
  if (problem) throw new Error(problem);
  const nextControls = scenarioControlsFromSettings({ date: controls?.date ?? origin.date,
    volShift: (controls?.volShift ?? 0) * 100, spotRange }, next);
  nextControls.date = Math.max(next.asOf, Math.min(nextControls.date, ...next.legs.map((leg) => optionExpirationClose(leg.expiration))));
  return { position: next, controls: nextControls };
}

export interface SavedScenarioStrategy {
  id: string;
  name: string;
  position: ScenarioPosition;
  controls: ScenarioControls;
}

/** A stable fallback also keeps useSyncExternalStore snapshots referentially stable. */
export const EMPTY_SAVED_STRATEGIES: SavedScenarioStrategy[] = [];

/** Restore independent snapshots; malformed entries cannot crash the saved-strategy picker. */
export function restoreSavedStrategies(input: unknown): { strategies: SavedScenarioStrategy[]; warnings: string[] } {
  if (!Array.isArray(input)) return { strategies: [], warnings: ["Saved strategies could not be read."] };
  const strategies: SavedScenarioStrategy[] = [];
  const warnings: string[] = [];
  const ids = new Set<string>();
  for (const [index, raw] of input.entries()) {
    try {
      if (!raw || typeof raw !== "object") throw new Error("invalid saved entry");
      const entry = raw as SavedScenarioStrategy;
      if (typeof entry.id !== "string" || !entry.id.trim() || typeof entry.name !== "string" || !entry.name.trim()) {
        throw new Error("missing strategy name or id");
      }
      if (ids.has(entry.id)) throw new Error("duplicate strategy id");
      if (!entry.controls || ["date", "volShift", "spotRange"].some((key) =>
        typeof entry.controls[key as keyof ScenarioControls] !== "number" || !Number.isFinite(entry.controls[key as keyof ScenarioControls]))) {
        throw new Error("invalid scenario controls");
      }
      const scenario = buildScenario(entry.position, entry.controls);
      strategies.push({ id: entry.id, name: entry.name.trim(),
        position: { ...scenario.position, legs: scenario.position.legs.map((leg) => ({ ...leg })) }, controls: { ...scenario.controls } });
      ids.add(entry.id);
    } catch (error) {
      warnings.push(`Saved strategy ${index + 1}: ${errorMessage(error)}`);
    }
  }
  return { strategies, warnings };
}
