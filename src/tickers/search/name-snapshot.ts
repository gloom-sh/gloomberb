/** Version 1 was an unversioned list of A shares: [code, name, reading, optional XD alias]. */
export interface SnapshotListing {
  code: string;
  exchange: "HKEX" | "SSE" | "SZSE";
  currency: "CNY" | "HKD";
  type: "EQUITY" | "ETF";
  name: string;
  reading: string;
  alias?: string;
  hkdCounter?: string;
  manager?: string;
  shortName?: string;
  shortReading?: string;
  former?: { name: string; reading: string; notice: string };
}

interface NameSnapshot {
  version?: number;
  source: string[];
  asOf: string;
  fetchedAt: string;
  sourceDates?: Record<string, string>;
  names: unknown[][];
}

/** Validate the identity before indexing a generated row. Only legacy stocks infer a venue. */
export function decodeNames(snapshot: NameSnapshot): SnapshotListing[] {
  const version = snapshot.version ?? 1;
  if (version !== 1 && version !== 2) throw new Error("Unsupported name snapshot version");
  return snapshot.names.map((row): SnapshotListing => {
    if (version === 1) {
      const [code, name, reading, alias] = row as string[];
      if (!code || !/^[036]\d{5}$/.test(code) || !name || !reading) throw new Error("Invalid legacy A share");
      return { code, exchange: code.startsWith("6") ? "SSE" : "SZSE", currency: "CNY", type: "EQUITY",
        name, reading, ...(alias ? { alias } : {}) };
    }
    const [code, exchange, currency, type, name, reading, extra] = row;
    if (typeof code !== "string" || typeof name !== "string" || !name || typeof reading !== "string" || !reading
      || (type !== "EQUITY" && type !== "ETF") || (currency !== "CNY" && currency !== "HKD")
      || (exchange !== "HKEX" && exchange !== "SSE" && exchange !== "SZSE")) throw new Error("Invalid listing");
    if (exchange === "HKEX") {
      if (type !== "EQUITY" || !/^\d{4,5}$/.test(code)) throw new Error("Invalid HKEX equity");
    } else if (currency !== "CNY" || !/^\d{6}$/.test(code)) {
      throw new Error("Invalid mainland listing");
    }
    const fields = extra as Pick<SnapshotListing, "manager" | "shortName" | "shortReading" | "alias" | "former" | "hkdCounter"> | undefined;
    if (type === "ETF" && (typeof fields?.manager !== "string" || !fields.manager.trim())) {
      throw new Error("Missing ETF manager");
    }
    if (fields?.shortName !== undefined || fields?.shortReading !== undefined) {
      if (typeof fields.shortName !== "string" || !fields.shortName
        || typeof fields.shortReading !== "string" || !fields.shortReading) throw new Error("Incomplete short name");
    }
    if (fields?.former !== undefined) {
      const { name, reading, notice } = fields.former;
      if (!name || !reading || !/^https:\/\/www\.(sse\.com\.cn|szse\.cn)\/disclosure\//.test(notice)) {
        throw new Error("Invalid former name or notice");
      }
    }
    return { ...fields, code, exchange, currency, type, name, reading };
  });
}
