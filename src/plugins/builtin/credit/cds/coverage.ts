import { useCallback } from "react";
import { useAsyncResource } from "../../../../react/async-resource";
import { useAutoRefresh } from "../../../../react/auto-refresh";
import type { CloudCdsLevelPayload } from "../../../../api-client";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { resolveTickerInstrumentKind } from "../../../../tickers/instrument-kind";
import type { TickerFinancials } from "../../../../types/financials";
import type { TickerRecord } from "../../../../types/ticker";
import { parsePublicTickerKey } from "../../../../utils/exchanges";
import { isKnownNonUsListing } from "../../../../utils/sec";
import { debtIssuingEntity } from "../../shared/debt-issuers";
import { loadCdsLevels, loadCdsSpreadHistory } from "./client";
import { compatibleLegalForms, displayIssuerName, issuerNameOf, latestLevelOf, spreadLevelsOf, stripLegalForms, type CdsSpreadLevel } from "./model";

/** The reference entity a listing's CDS trades on, with its latest 5Y level: null where the free preview only names it. */
export interface CdsCoverage {
  issuer: string;
  level: CdsSpreadLevel | null;
}

/** Words the tape cuts short, as a listing's name spells them: `Travelers Cos Inc`, `Natl Aust Bk Ltd`. */
const TAPE_WORDS: ReadonlyMap<string, string> = new Map(Object.entries({
  aust: "australia", bk: "bank", bkg: "banking", bldrs: "builders", cdn: "canadian", cie: "compagnie",
  comm: "commerce", comwlth: "commonwealth", cos: "companies", engy: "energy", finl: "financial", gp: "group",
  hldgs: "holdings", intl: "international", la: "louisiana", matls: "materials", mtn: "mountain",
  natl: "national", pac: "pacific", pptys: "properties", rlty: "realty", st: "saint", utd: "united", zld: "zealand",
}));

const UMLAUTS: Readonly<Record<string, string>> = { ä: "ae", ö: "oe", ü: "ue" };

/** Forms an operating subsidiary or a partnership takes: a listing's name that does not state one is not that entity. */
const UNLISTED_FORMS = ["bv", "gmbh", "llc", "lp", "pty", "sarl"];

interface EntityName {
  /** The words that tell it apart, spelled one way and joined, so `L M Ericsson` is `LM Ericsson`. */
  words: string;
  /** The legal forms it states. */
  forms: string[];
}

function entityName(name: string): EntityName {
  const { stem, forms } = stripLegalForms(name);
  const words = stem.split(" ")
    .filter((word, index, all) => word !== "of" && word !== "and" && !(word === "in" && index > 0 && index === all.length - 1))
    .map((word) => TAPE_WORDS.get(word) ?? word);
  // A Finnish Oyj is a Corporation in English: `Nokia Corporation` in New York is `Nokia Oyj`.
  return { words: words.join(""), forms: forms.map((form) => form === "oyj" ? "corp" : form) };
}

type CoveredEntity = EntityName & { payload: CloudCdsLevelPayload };

const entitiesByLevels = new WeakMap<readonly CloudCdsLevelPayload[], ReadonlyMap<string, CoveredEntity[]>>();

/** The covered entities by their words, read once per list: a pane asks on every quote. */
function coveredEntities(levels: readonly CloudCdsLevelPayload[]): ReadonlyMap<string, CoveredEntity[]> {
  let entities = entitiesByLevels.get(levels);
  if (!entities) {
    entities = Map.groupBy(
      levels.filter((payload) => typeof payload.issuer === "string" && payload.issuer.trim())
        .map((payload) => ({ ...entityName(payload.issuer), payload })),
      (entity) => entity.words,
    );
    entitiesByLevels.set(levels, entities);
  }
  return entities;
}

/**
 * The covered entities that are the listed company itself. Whole names only: `Block, Inc.` is not
 * `Block Financial LLC`, `Linde plc` is not `Linde GmbH`, and `Pfizer Limited` in Mumbai is not `Pfizer Inc.`.
 */
function entitiesNamed(listing: string, levels: readonly CloudCdsLevelPayload[]): CloudCdsLevelPayload[] {
  // The tape also writes an umlaut out: `Hannover Rueck SE`.
  const writtenOut = listing.normalize("NFC").replace(/[äöü]/gi, (letter) => UMLAUTS[letter.toLowerCase()]!);
  return [...new Set([listing, writtenOut])].flatMap((spelling) => {
    const { words, forms } = entityName(issuerNameOf(spelling));
    return (coveredEntities(levels).get(words) ?? [])
      .filter((entity) => compatibleLegalForms(forms, entity.forms)
        && UNLISTED_FORMS.every((form) => forms.includes(form) || !entity.forms.includes(form)))
      .map((entity) => entity.payload);
  });
}

/**
 * The covered entity an equity's CDS references: the one its debt is issued by where that is not the company itself
 * (`T-Mobile USA, Inc.` for TMUS), else the company by its own name. Null where the tape has no level for it; the
 * free `preview` withholds every level, so there a name alone is coverage.
 */
export function cdsCoverageOf(
  ticker: TickerRecord | null | undefined,
  financials: TickerFinancials | null | undefined,
  levels: readonly CloudCdsLevelPayload[],
  preview = false,
): CdsCoverage | null {
  if (!ticker || resolveTickerInstrumentKind(ticker, financials) !== "equity") return null;
  // The entities are keyed by US symbol: SIRI in Bangkok is Sansiri, not Sirius XM.
  const entity = isKnownNonUsListing(ticker) ? null : debtIssuingEntity(parsePublicTickerKey(ticker.metadata.ticker).symbol);
  const names = entity ? [entity] : [ticker.metadata.name, financials?.quote?.name];
  for (const name of names) {
    if (!name?.trim()) continue;
    // Two spellings of one entity can both have a level (`Sealed Air Corp US`): the newest stands for it.
    const [newest] = entitiesNamed(name, levels).toSorted((left, right) => right.date.localeCompare(left.date));
    const level = newest ? [...spreadLevelsOf([newest]).values()][0] : undefined;
    if (newest && (level || preview)) return { issuer: entity ?? displayIssuerName(newest.issuer), level: level ?? null };
  }
  return null;
}

const NO_COVERAGE = { coverage: null, loading: false } as const;

/**
 * `cdsCoverageOf` from the one list of covered issuers every CDS view shares, so it costs a ticker no request of its
 * own. Null while the list loads and where it is unavailable.
 */
export function useCdsCoverage(
  ticker: TickerRecord | null | undefined,
  financials: TickerFinancials | null | undefined,
  enabled = true,
): { coverage: CdsCoverage | null; loading: boolean } {
  const asked = enabled && !!ticker && resolveTickerInstrumentKind(ticker, financials) === "equity";
  // Another account or plan reads another list. The company stays covered while that loads, so the Credit tab stays
  // open; the level the last account read does not stay.
  const scope = useCloudDisplayScope();
  const list = useCallback(async () => ({ scope, ...await loadCdsLevels() }), [scope]);
  const { data, loading, updatedAt, load } = useAsyncResource(asked ? list : null, { keepPreviousData: true });
  useAutoRefresh(updatedAt, load);
  if (!asked) return NO_COVERAGE;
  const coverage = data ? cdsCoverageOf(ticker, financials, data.levels, data.preview) : null;
  if (data?.scope === scope) return { coverage, loading: false };
  return { coverage: coverage && { ...coverage, level: null }, loading };
}

/** A listing's coverage with its level. The free preview only names the company, so its one level is read for it. */
export function useCdsLevel(ticker: TickerRecord | null | undefined, financials: TickerFinancials | null | undefined): CdsCoverage | null {
  const { coverage, loading } = useCdsCoverage(ticker, financials);
  const scope = useCloudDisplayScope();
  const issuer = coverage && !coverage.level && !loading ? coverage.issuer : null;
  const request = useCallback(async () => latestLevelOf(await loadCdsSpreadHistory(issuer!)), [issuer, scope]);
  const { data, updatedAt, load } = useAsyncResource(issuer ? request : null);
  useAutoRefresh(updatedAt, load);
  return issuer ? { issuer, level: data } : coverage;
}
