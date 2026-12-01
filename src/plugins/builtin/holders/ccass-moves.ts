import {
  latestVerifiedCcassSession,
  type HkCcassBigChangeRow,
  type HkCcassBigChangesOptions,
  type HkCcassBigChangesPayload,
  type HkCcassMovesScope,
  type HkCcassOverviewPayload,
} from "../../../api-client/hk-ccass";
import type { PageLoader, RowPage } from "../../../components/paged-rows";

/** Rows one page of moves asks for. */
const CCASS_MOVES_PAGE_SIZE = 150;

/** The size of move the list starts from, in percent of the company: the smallest the market list keeps. */
export const CCASS_DEFAULT_MIN_MOVE = "0.25";

/** The sizes of move the list can be cut to, as the site offers them. */
export const CCASS_MIN_MOVE_OPTIONS = [
  { value: CCASS_DEFAULT_MIN_MOVE, label: "0.25%+" },
  { value: "1", label: "1%+" },
  { value: "5", label: "5%+" },
] as const;

export type CcassMinMove = (typeof CCASS_MIN_MOVE_OPTIONS)[number]["value"];

/**
 * How current a CCASS view is, as its capture's status line and its `fn` report date it: the settlement day its
 * holdings are of (`CCASS settlement Mon 30 Nov 2026 · not a live feed`), never the quotes the page loaded beside
 * them. Null while no day is known.
 */
export function ccassSettlementFreshness(date: string | null | undefined): { asOf: string; status: "not-a-feed"; asOfLabel: string } | null {
  return date ? { asOf: date, status: "not-a-feed", asOfLabel: "CCASS settlement" } : null;
}

export function isCcassMinMove(value: unknown): value is CcassMinMove {
  return CCASS_MIN_MOVE_OPTIONS.some((option) => option.value === value);
}

/** The reads a list of moves makes. */
export interface CcassMovesClient {
  getHkCcassOverview(options: { signal?: AbortSignal }): Promise<Pick<HkCcassOverviewPayload, "topBigChanges">>;
  getHkCcassBigChanges(scope: HkCcassMovesScope, options: HkCcassBigChangesOptions): Promise<HkCcassBigChangesPayload>;
}

/**
 * The session a list of moves opens on: the latest with verified big changes,
 * or a null date when none is on record yet. A failed read throws, so the
 * list says it is unavailable instead of reading every session in its place.
 */
export async function readLatestCcassSession(client: CcassMovesClient, signal?: AbortSignal): Promise<{ date: string | null }> {
  const overview = await client.getHkCcassOverview({ signal });
  return { date: latestVerifiedCcassSession(overview) };
}

export interface CcassMovesFilters {
  depositsOnly: boolean;
  minMove: CcassMinMove;
  /** An HK code or a linked ADR, as typed; null for every stock. */
  code: string | null;
}

/** One page of moves, with how many match in all and the last session on record. */
export interface CcassMovesPage extends RowPage<HkCcassBigChangeRow> {
  total: number;
  latestDate: string | null;
}

export function ccassMoveId(row: Pick<HkCcassBigChangeRow, "date" | "code" | "partId">): string {
  return `${row.date}:${row.code}:${row.partId}`;
}

/** What the code field holds, as the list asks for it: null when empty. */
export function ccassCodeFilter(text: string): string | null {
  const code = text.trim().toUpperCase().slice(0, 24);
  return code || null;
}

/**
 * The pages of moves of one scope and set of filters. A session's pages only
 * ever hold that session's moves: an answer with another day's is a failure,
 * never shown under the session's date.
 */
export function createCcassMovesLoader(
  client: CcassMovesClient,
  scope: HkCcassMovesScope,
  filters: CcassMovesFilters,
  pageSize = CCASS_MOVES_PAGE_SIZE,
): PageLoader<CcassMovesPage> {
  return async ({ offset, signal }) => {
    const payload = await client.getHkCcassBigChanges(scope, {
      depositsOnly: filters.depositsOnly,
      minPct: filters.minMove === CCASS_DEFAULT_MIN_MOVE ? undefined : Number(filters.minMove),
      code: filters.code ?? undefined,
      limit: pageSize,
      offset,
      signal,
    });
    const rows = Array.isArray(payload?.rows) ? payload.rows : null;
    if (!rows) throw new Error("The CCASS moves could not be read.");
    if (scope !== "history" && rows.some((row) => row.date !== scope.date)) {
      throw new Error("The CCASS moves of this session could not be read.");
    }
    const total = Number.isFinite(payload.total) ? payload.total : 0;
    const nextOffset = offset + rows.length;
    return { rows, total, latestDate: payload.latestDate ?? null, hasMore: rows.length > 0 && nextOffset < total, nextOffset };
  };
}
