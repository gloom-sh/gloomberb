import { apiClient } from "../../../../api-client";
import type { FailsToDeliverPayload, OtcVolumePayload, ShortSidePublication } from "../../../../api-client/short-side-publications";
import { isCalendarDay, isHttpUrl, isIsoInstant, isNonEmptyText, isNonNegative, isNonNegativeInt, isNullableCalendarDay, isNullableNonNegative, isNullableNonNegativeInt, isStringArray, isText } from "../../../../utils/guards";
import { createCloudEndpoint, unavailableOnServer } from "../../shared/cloud-resource";

export type PublicationKind = "ftd" | "ats";
export type PublicationPayload = FailsToDeliverPayload | OtcVolumePayload;
const sharesOrNull = (value: unknown) => value === null || (isNonNegative(value) && value <= Number.MAX_SAFE_INTEGER);

function validateEnvelope(payload: ShortSidePublication<unknown>, symbol: string): boolean {
  return !!payload && payload.symbol === symbol && ["available", "partial", "unavailable"].includes(payload.status)
    && isNullableCalendarDay(payload.asOf) && isNullableCalendarDay(payload.sourceAsOf)
    && (payload.loadedAt === null || isIsoInstant(payload.loadedAt)) && isIsoInstant(payload.fetchedAt)
    && !!payload.source && isText(payload.source.name) && isHttpUrl(payload.source.url) && isText(payload.source.cadence)
    && isStringArray(payload.warnings)
    && Array.isArray(payload.history) && !!payload.coverage && isCalendarDay(payload.coverage.from) && isCalendarDay(payload.coverage.to)
    && payload.coverage.from <= payload.coverage.to && isNonNegativeInt(payload.coverage.publications)
    && (payload.history.length > 0 ? payload.status !== "unavailable" && payload.asOf !== null : payload.status === "unavailable" && payload.asOf === null);
}

/** Reject mixed symbols, duplicate identities and inconsistent category totals; preserve missing values. */
function validatePublication(payload: PublicationPayload, symbol: string, kind: PublicationKind): PublicationPayload {
  const invalid = () => { throw new Error(`The server returned invalid ${kind === "ftd" ? "fails-to-deliver" : "weekly off-exchange volume"} history`); };
  if (!validateEnvelope(payload, symbol)) return invalid();
  let previous = "";
  const identities = new Set<string>();
  for (const row of payload.history) {
    if (!row || !isHttpUrl(row.sourceUrl)) return invalid();
    let observed: string;
    let identity: string;
    if (kind === "ftd") {
      if (!("date" in row) || !isCalendarDay(row.date) || !isNonEmptyText(row.cusip) || !isNonNegativeInt(row.quantity)
        || !isNullableNonNegative(row.price) || !isText(row.description)) return invalid();
      observed = row.date;
      identity = `${row.date}:${row.cusip}`;
    } else {
      if (!("weekStart" in row) || !isCalendarDay(row.weekStart) || new Date(row.weekStart).getUTCDay() !== 1
        || ![row.atsShares, row.nonAtsShares, row.totalShares].every(sharesOrNull)
        || ![row.atsTrades, row.nonAtsTrades].every(isNullableNonNegativeInt)
        || !isNullableNonNegative(row.atsSharePercent) || row.atsSharePercent !== null && row.atsSharePercent > 100) return invalid();
      const complete = row.atsShares !== null && row.nonAtsShares !== null;
      const total = complete ? row.atsShares! + row.nonAtsShares! : null;
      if (row.totalShares !== total || (!total ? row.atsSharePercent !== null
        : row.atsSharePercent === null || Math.abs(row.atsSharePercent - row.atsShares! / total * 100) > 0.0001)) return invalid();
      observed = row.weekStart;
      identity = observed;
    }
    if (observed < previous || observed < payload.coverage.from || observed > payload.coverage.to || identities.has(identity)) return invalid();
    previous = observed;
    identities.add(identity);
  }
  if (payload.history.length && payload.asOf !== previous) return invalid();
  return payload;
}

type PublicationClient = Pick<typeof apiClient, "getCloudFailsToDeliver" | "getCloudOtcVolume">;
type PublicationArgs = { symbol: string; kind: PublicationKind };

const publicationEndpoint = createCloudEndpoint<PublicationArgs, PublicationPayload, PublicationClient>({
  kind: "short-side-publications",
  schemaVersion: 2,
  policy: { staleMs: 60 * 60_000, expireMs: 30 * 24 * 60 * 60_000 },
  key: ({ symbol, kind }) => `${kind}:${symbol}`,
  defaultClient: apiClient,
  fetch: async ({ symbol, kind }, client) => {
    try {
      return kind === "ftd" ? await client.getCloudFailsToDeliver(symbol) : await client.getCloudOtcVolume(symbol);
    } catch (error) {
      throw unavailableOnServer(error, `${kind === "ftd" ? "Fails to deliver" : "Weekly off-exchange volume"} is not available yet.`, [404, 503]);
    }
  },
  validate: (data, { symbol, kind }) => validatePublication(data, symbol, kind),
});

export const publicationCache = publicationEndpoint.cache;
export const fetchPublication = (symbol: string, kind: PublicationKind, client: PublicationClient = apiClient): Promise<PublicationPayload> =>
  publicationEndpoint.fetch({ symbol, kind }, { client });
export const cachedPublication = (symbol: string, kind: PublicationKind) =>
  publicationEndpoint.cached({ symbol, kind });
export const loadPublication = (symbol: string, kind: PublicationKind, force = false) =>
  publicationEndpoint.load({ symbol, kind }, { force });
