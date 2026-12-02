import { createTtlCache, type TtlCache } from "../../../data/ttl-cache";
import type { HeadlessPaneContext } from "../../../types/headless";
import type { PaneLock } from "../../../types/plugin";
import { settleWithin, signalWithTimeout } from "../../../utils/async-deadline";
import { logFailure } from "../../../utils/log-failure";

/** A lock note on one line, as JSON and CSV say why a locked report is empty and as an error carries it. */
export function lockNoteReason(note: string): string {
  return note.replace(/\s*\n\s*/g, " ");
}

/** What a route's data check reads through: a report's context, or the little of one a pane's wall has. */
export type FreeRouteContext = Pick<HeadlessPaneContext, "marketData" | "apiClient" | "signal" | "resolveInstrument">;

/**
 * A free command a lock note can name in place of the locked function: what
 * it lists, and whether it has data for the symbol the reader asked about. A
 * note never sends a reader to a command that answers "No data".
 */
export interface FreeRoute {
  /** The command and what it lists, finishing "Free, with no sign-in: ...". Run it signed out before naming it. */
  text(ticker: string, company: string): string;
  /**
   * The same route as the pane's wall names it, in a few words finishing
   * "Free: ..." with no period: the function a reader of the app opens
   * (`SEC lists the 8-Ks, each with its items`), or the page.
   */
  wall(ticker: string): string;
  /**
   * Whether the route has data for the symbol, read as the route reads it.
   * Leave it out only for a route that answers for every symbol the function
   * takes. A read that fails, or is still out after a few seconds, counts as
   * no data; pass `context.signal` on to reads that take one.
   */
  answers?(symbol: string, context: FreeRouteContext): Promise<boolean | null>;
}

/** A refused read asks for its note twice (the error it throws, then the report), so an answer is kept a while. */
const ANSWER_TTL_MS = 5 * 60_000;

/**
 * How long a note waits on its routes' data checks, all of them together: a
 * check still out then counts as no data, so a stalled service costs the note
 * its route, never the reader's command.
 */
const ROUTE_CHECK_WAIT_MS = 3_000;

/**
 * How many symbols one route keeps an answer for. A pane's wall asks for every
 * ticker it is opened on, so over a long session the answers are bounded and
 * one that ran out leaves when the next is kept.
 */
const ANSWERS_KEPT = 200;

const answers = new WeakMap<FreeRoute, TtlCache<boolean | null>>();

const answerKey = (symbol: string) => symbol.trim().toUpperCase();

/**
 * Whether the route has data for the symbol, null when its check failed or was
 * still out at the deadline. A check that answered is kept for the TTL; one
 * that failed or ran out of time is dropped, so the next note checks again
 * rather than hiding the route for minutes over one slow read.
 */
async function routeAnswers(route: FreeRoute, check: NonNullable<FreeRoute["answers"]>, symbol: string, context: FreeRouteContext, deadline: number): Promise<boolean | null> {
  const bySymbol = answers.get(route) ?? createTtlCache<boolean | null>({ ttlMs: ANSWER_TTL_MS, maxEntries: ANSWERS_KEPT, dropExpired: true });
  answers.set(route, bySymbol);
  const key = answerKey(symbol);
  const kept = bySymbol.load(key, () => {
    // The check's own reads stop at the deadline where they take a signal.
    const signal = signalWithTimeout(context.signal, Math.max(0, deadline - Date.now()));
    return check(symbol, { ...context, signal }).catch((error: unknown) => {
      logFailure("plugins.pro-lock-note", "Check a free route's data failed")(error);
      throw error;
    });
  });
  const answer = await settleWithin(kept, Math.max(0, deadline - Date.now()));
  // Only this check is dropped: a newer one for the symbol stays.
  if (answer === null) bySymbol.delete(key, kept);
  return answer;
}

/** A locked function as its `fn` note and its pane's wall describe it. */
export interface ProLock {
  /** The function's shortcut, such as `EK`; a pane that serves several names the one run in the lock. */
  token: string;
  /** What the function does, finishing "EK is part of Gloom Cloud Pro: it ...". */
  does: string;
  /** What the wall hides, as the object of "none of" and "to read": "it" or "them". */
  shows: "it" | "them";
  /**
   * The free routes, best first: the note and the wall name the first with
   * data for the symbol (`lockOffer`), or none.
   */
  free?: readonly FreeRoute[];
  /** What the wall asks for: Gloom Cloud Pro (default), or only a free Gloom account. */
  needs?: "pro" | "sign-in";
  /**
   * Whether the function takes a ticker: `none` for a board such as FLOW,
   * `optional` for one that also lists every company (CALLS, JOBS), where the
   * command repeats the ticker only when the reader gave one. Default `ticker`.
   */
  argument?: "ticker" | "optional" | "none";
  /**
   * For a function that reads what its free routes read (RISK the SEC's
   * 10-Ks and 20-Fs, FLOW the listing's options): the sentence the note
   * says when every route answered that the symbol has none. The note then
   * gives no unlock instructions for that request, and the wall gives way to
   * the sentence alone: upgrading won't add coverage for that listing.
   */
  noneFor?: (ticker: string) => string;
}

/**
 * What a lock has for the reader besides its ask, decided once for the `fn`
 * note and the pane's wall, so neither says what the other does not.
 */
export interface LockOffer {
  /** The best free route with data for the symbol, or null. */
  free: FreeRoute | null;
  /** No plan reads anything for the symbol (`noneFor`), so nothing asks for an account or an upgrade. */
  uncovered: boolean;
}

/** Routes past the first that needs no check are never named, so they are not checked. */
function candidateRoutes(routes: readonly FreeRoute[]): readonly FreeRoute[] {
  const unchecked = routes.findIndex((route) => !route.answers);
  return unchecked < 0 ? routes : routes.slice(0, unchecked + 1);
}

/**
 * The offer the candidates' answers make, best first, up to the first with
 * data: GUIDE's guidance ranges where it covers the company, else its 8-Ks.
 * Every check answering no leaves the symbol uncovered where the function
 * reads what they read; a failed or stalled one is not known to.
 */
function offerFrom(pane: Pick<ProLock, "noneFor">, candidates: readonly FreeRoute[], answered: ReadonlyArray<boolean | null>): LockOffer {
  const first = answered.indexOf(true);
  if (first >= 0) return { free: candidates[first]!, uncovered: false };
  return { free: null, uncovered: !!pane.noneFor && candidates.length > 0 && answered.length === candidates.length && answered.every((answer) => answer === false) };
}

/**
 * What the lock offers for the symbol. The routes' checks run together under
 * one deadline, so a stalled first route neither holds the answer past it nor
 * keeps the next route from being named. Without a symbol the routes read
 * `<ticker>` and the first is named; without a way to read data, only a route
 * that answers for every symbol is.
 */
export async function lockOffer(pane: Pick<ProLock, "free" | "noneFor">, symbol: string | null, context?: FreeRouteContext): Promise<LockOffer> {
  const routes = pane.free ?? [];
  if (!symbol) return { free: routes[0] ?? null, uncovered: false };
  const candidates = candidateRoutes(routes);
  const deadline = Date.now() + ROUTE_CHECK_WAIT_MS;
  const checks = candidates.map((route) => !route.answers ? Promise.resolve(true)
    : context ? routeAnswers(route, route.answers, symbol, context, deadline) : Promise.resolve(null));
  const answered: Array<boolean | null> = [];
  for (const check of checks) {
    const answer = await check;
    answered.push(answer);
    if (answer) break;
  }
  return offerFrom(pane, candidates, answered);
}

/**
 * The offer where it takes no asking: no symbol, no route to check, or every
 * check it rests on answered within the TTL. Null while one would have to
 * run. For a wall drawn again (a tab switched back to), which then never
 * shows its wait a second time.
 */
export function knownLockOffer(pane: Pick<ProLock, "free" | "noneFor">, symbol: string | null): LockOffer | null {
  const routes = pane.free ?? [];
  if (!symbol) return { free: routes[0] ?? null, uncovered: false };
  const candidates = candidateRoutes(routes);
  const answered: Array<boolean | null> = [];
  for (const route of candidates) {
    const answer = route.answers ? answers.get(route)?.peek(answerKey(symbol)) : true;
    if (answer === undefined) return null;
    answered.push(answer);
    if (answer) break;
  }
  return offerFrom(pane, candidates, answered);
}

/** What a pane's wall says for its lock: one line under its ask, or the one sentence in its place. */
export interface LockWallCopy {
  /** Names the free route, as a wall's hint or the end of its message: "Free: SEC lists the 8-Ks, each with its items." */
  free?: string;
  /** Replaces the wall for a symbol no plan reads anything for: no sign-up, no upgrade. */
  none?: string;
}

/**
 * The wall's words for an offer, at the gate the wall stands for: the sign-in
 * wall of a session that is missing or unverified, or the upgrade wall of a
 * plan without access. A wall that only asks for a free account says its
 * route needs no sign-in, since the account it asks for is free too.
 */
export function lockWallCopy(pane: Pick<ProLock, "needs" | "noneFor">, offer: LockOffer, symbol: string | null, gate: PaneLock["gate"]): LockWallCopy {
  const ticker = symbol ?? "<ticker>";
  if (offer.uncovered && pane.noneFor) return { none: pane.noneFor(ticker) };
  if (!offer.free) return {};
  // A plan refused at the server is Pro whatever the function usually asks for.
  const pro = pane.needs !== "sign-in" || gate === "pro";
  return { free: `${pro ? "Free" : "No sign-in needed"}: ${offer.free.wall(ticker)}.` };
}

/**
 * The `reportLockNote` of a pane its wall covers whole (`useProFeatureWall`, a
 * scanner's denied state): what the function is and that a wall shows none of
 * it, what a free reader can still get and the command that reads it, and how
 * to unlock it. One shape for every lock a reader meets in `fn`, so a refused
 * read never ends in a bare "Sign in required".
 */
export async function proLockNote(lock: PaneLock, pane: ProLock): Promise<string> {
  const { gate, symbol, token: typed, verifyEmail } = lock;
  const token = typed ?? pane.token;
  const ticker = symbol ?? "<ticker>";
  // A plan refused at the server is Pro whatever the function usually asks for.
  const pro = pane.needs !== "sign-in" || gate === "pro";
  const without = gate === "pro" ? "On a free account" : verifyEmail ? "Until the email is verified" : "Signed out";
  const what = pro ? "is part of Gloom Cloud Pro" : "needs a free Gloom sign-in";
  const account = verifyEmail
    ? "verify your email (Ctrl+P, Resend Verification Email)"
    : `log in or sign up${pro ? "" : " free"} from the command bar (Ctrl+P, Log In or Sign Up)`;
  const unlock = gate === "pro"
    ? `To read ${pane.shows} in ${token}, upgrade in the app (gloom, then Ctrl+P, UPGRADE)`
    : `To read ${pane.shows} in ${token}, open the app (gloom), ${account}${pro ? ", then upgrade (Ctrl+P, UPGRADE)" : ""}`;
  // Unlocking reads nothing for a symbol none of the function's own data covers: it is named only where it has some.
  const { free, uncovered } = await lockOffer(pane, symbol, lock.context);
  const bare = pane.argument === "none" || (pane.argument === "optional" && !symbol);
  const command = bare ? `gloom fn ${token}` : `gloom fn ${token} ${ticker}`;
  return [
    `${token} ${what}: ${pane.does}. ${without} it shows none of ${pane.shows}.`,
    ...free ? [`Free, with no sign-in: ${free.text(ticker, symbol ?? "the company")}`] : [],
    ...uncovered ? [pane.noneFor!(ticker)] : [],
    ...uncovered ? [] : [`${unlock}; ${command} then reads with that session.`],
  ].join("\n");
}
