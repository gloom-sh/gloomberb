import type { HeadlessPaneFreshness } from "../../../../types/headless";
import { footerDate } from "../../../../components/layout/pane/footer/freshness";
import { surfaceSheetSnapshot, surfaceSheetTenors, type SurfaceExpiry, type SurfaceSnapshot } from "./model";
import { formatReaderClockLabel, parseInstant, readerDate } from "../../../../utils/utc-time";
import type { OptionsSessionInstrument } from "../../shared/volatility/live-session";
import { optionReportSession } from "../../shared/volatility/option-snapshot";

/** In session, while visible, a real-time surface reloads at this cadence. */
export const SURFACE_LIVE_RELOAD_MS = 15_000;

type SurfaceSheetTenors = ReadonlyArray<{ label: string; years: number }>;

/** The constant maturities the 3D sheet drew for one settled set of listed expiries. */
export interface SurfaceSheetAxes {
  identity: string;
  /** Constant maturities of a delta sheet; null draws the listed expiries. */
  tenors: SurfaceSheetTenors | null;
}

export interface StableSurfaceSheet<T extends SurfaceSnapshot> {
  snapshot: T;
  omitted: SurfaceExpiry[];
  tenors: SurfaceSheetTenors | null;
  /** Axes to hold for the next reload; null while the snapshot is still loading. */
  axes: SurfaceSheetAxes | null;
}

function sheetIdentity(snapshot: SurfaceSnapshot): string {
  return `${snapshot.symbol}|${snapshot.expiries.map((entry) => entry.expiration).join(",")}`;
}

/**
 * The 3D sheet's rows and constant maturities. Rows are always the smiles the
 * sheet rule accepts, so a fit that falls back never draws a hole or a wall.
 * A reload over the same listed expiries keeps the constant maturities it drew
 * before, even when an edge smile drops out, so a delta sheet keeps its shape
 * and the renderer can morph it; listed rows change only when a fit does.
 * Another underlying, a different set of expiries or a snapshot still loading
 * chooses afresh.
 */
export function stableSurfaceSheet<T extends SurfaceSnapshot>(snapshot: T, previous: SurfaceSheetAxes | null): StableSurfaceSheet<T> {
  const settled = snapshot.loaded >= snapshot.requested;
  const identity = sheetIdentity(snapshot);
  const sheet = surfaceSheetSnapshot(snapshot);
  const held = settled && previous?.identity === identity ? previous : null;
  const tenors = held ? held.tenors : surfaceSheetTenors(sheet.snapshot);
  return { ...sheet, tenors, axes: held ?? (settled ? { identity, tenors } : null) };
}


/**
 * What the surface's quotes are and when they were observed: the oldest
 * loaded expiry sets the as-of, so a slow slice is never passed off as fresh.
 * Real-time only when every loaded slice is; nothing here says "live".
 * Timestamps from an earlier reader day carry their date (`footerDate`);
 * closed US options sessions state `markets closed`.
 */
export function surfaceFreshnessLabel(
  snapshot: SurfaceSnapshot,
  defaultDelayMinutes: number,
  options: { closed?: boolean; now?: number } = {},
): string | null {
  const loaded = snapshot.expiries.filter((entry) => entry.state !== "loading");
  if (!loaded.length) return null;
  const now = options.now ?? Date.now();
  const realtime = loaded.filter((entry) => entry.dataSource === "live").length;
  const delay = Math.max(0, ...loaded.map((entry) => entry.dataSource === "live" ? 0 : entry.delayMinutes ?? 0)) || defaultDelayMinutes;
  const basis = realtime === loaded.length ? "real-time" : realtime > 0 ? "mixed real-time and delayed" : `${delay}m delayed`;
  const observed = loaded.map((entry) => entry.asOf ? parseInstant(entry.asOf) : Number.NaN).filter(Number.isFinite);
  const earliest = observed.length ? Math.min(...observed) : null;
  const stamp = earliest == null ? null
    : readerDate(earliest) === readerDate(now)
      ? formatReaderClockLabel(earliest, true)
      : footerDate(earliest)?.full ?? formatReaderClockLabel(earliest, true);
  return [basis, options.closed ? "markets closed" : null, stamp ? `as of ${stamp}` : null].filter(Boolean).join(" · ");
}

/**
 * The same facts as `surfaceFreshnessLabel`, as a report dates them: the
 * oldest loaded expiry's quote time, real-time only when every slice is, else
 * delayed by the most any slice is, and stale when one is. A view of one
 * expiry (the smile) passes that expiry alone: every route dates a view by
 * the oldest quote it shows. When `session` is set (US listed options),
 * includes a session observation so closed-market reports state `markets closed`.
 */
export function surfaceFeedFreshness(
  snapshot: Pick<SurfaceSnapshot, "expiries">,
  defaultDelayMinutes: number,
  session?: OptionsSessionInstrument,
): Pick<HeadlessPaneFreshness, "asOf" | "status" | "delayMinutes" | "observations"> | null {
  const loaded = snapshot.expiries.filter((entry) => entry.state !== "loading");
  if (!loaded.length) return null;
  const observed = loaded.map((entry) => entry.asOf ? parseInstant(entry.asOf) : Number.NaN).filter(Number.isFinite);
  const asOfIso = observed.length ? new Date(Math.min(...observed)).toISOString() : undefined;
  const asOf = asOfIso ? { asOf: asOfIso } : {};
  const stale = loaded.some((entry) => entry.stale);
  const observations = session
    ? { observations: [{ ...(asOfIso ? { asOf: asOfIso } : {}), ...optionReportSession(session), ...(stale ? { stale: true } : {}) }] }
    : {};
  if (stale) return { ...asOf, ...observations, status: "stale" };
  if (loaded.every((entry) => entry.dataSource === "live")) return { ...asOf, ...observations, status: "live" };
  const delay = Math.max(0, ...loaded.map((entry) => entry.dataSource === "live" ? 0 : entry.delayMinutes ?? 0)) || defaultDelayMinutes;
  return { ...asOf, ...observations, status: "delayed", delayMinutes: delay };
}
