import { readdir, readFile } from "fs/promises";
import { join } from "path";

const LISTING_BATCH = /^POST \/api\/market\/(quotes|financials)\/batch\n/;

interface Target { symbol: string; exchange?: string }
interface Item extends Target { status: string }
interface ExpiryAnswer { status: string; data?: unknown; expirationDate?: number }

function parseBatch(label: string): { scope: string; targets: Target[] } | null {
  const prefix = LISTING_BATCH.exec(label);
  if (!prefix) return null;
  let body: Record<string, unknown> | null;
  try { body = JSON.parse(label.slice(prefix[0].length)); } catch { return null; }
  if (!body) return null;
  const { targets, ...options } = body;
  if (!Array.isArray(targets) || !targets.every((target) => typeof target?.symbol === "string")) return null;
  return { scope: JSON.stringify([prefix[1], Object.entries(options).sort()]), targets };
}

function itemKey(scope: string, { symbol, exchange }: Target): string {
  return JSON.stringify([scope, symbol, exchange || ""]);
}

async function snapshotMetadata(dir: string): Promise<string[]> {
  const files = await readdir(dir).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return files.filter((file) => /^[\da-f]{40}\.json$/.test(file)).sort();
}

async function indexListings(dir: string, metadata: string[]): Promise<Map<string, Item>> {
  const readBatch = async (file: string) => {
    const meta = JSON.parse(await readFile(join(dir, file), "utf8"));
    if (meta.status !== 200 || typeof meta.label !== "string") return null;
    const batch = parseBatch(meta.label);
    if (!batch) return null;
    const response = await Bun.file(join(dir, file.replace(/\.json$/, ".body"))).json();
    if (response.stale === true || response.providerMeta?.stale === true) return null;
    if (response.status !== "success" && response.status !== "partial") return null;
    const items: Item[] | undefined = response.data?.items;
    return Array.isArray(items) ? { ...batch, items } : null;
  };
  const records = new Map<string, Item>();
  for (let offset = 0; offset < metadata.length; offset += 32) {
    for (const batch of await Promise.all(metadata.slice(offset, offset + 32).map(readBatch))) {
      if (!batch) continue;
      const submitted = new Set(batch.targets.map((target) => itemKey(batch.scope, target)));
      for (const item of batch.items) {
        const key = itemKey(batch.scope, item);
        if (!submitted.has(key)) continue;
        const previous = records.get(key);
        if (!previous || (previous.status !== "success" && item.status === "success")) records.set(key, item);
      }
    }
  }
  return records;
}

function parseExpiries(label: string) {
  const match = /^GET \/api\/market\/options(\/batch)?\?([^\n]+)\n$/.exec(label);
  if (!match) return null;
  const params = new URLSearchParams(match[2]);
  const batch = !!match[1];
  const dates = params.get(batch ? "expirationDates" : "expirationDate");
  if (!params.get("symbol") || !dates || !/^\d+(,\d+)*$/.test(dates)) return null;
  if ([...params.keys()].some((key) => !["symbol", "exchange", batch ? "expirationDates" : "expirationDate"].includes(key))) return null;
  return { batch, scope: JSON.stringify([params.get("symbol"), params.get("exchange") ?? ""]), dates: dates.split(",").map(Number) };
}

async function indexExpiries(dir: string, metadata: string[]): Promise<Map<string, ExpiryAnswer>> {
  const records = new Map<string, ExpiryAnswer>();
  const readBatch = async (file: string) => {
    const meta = JSON.parse(await readFile(join(dir, file), "utf8"));
    const request = meta.status === 200 && typeof meta.label === "string" ? parseExpiries(meta.label) : null;
    if (!request) return null;
    const response = await Bun.file(join(dir, file.replace(/\.json$/, ".body"))).json();
    const items: ExpiryAnswer[] | undefined = request.batch ? response.data?.items
      : [{ ...response, expirationDate: request.dates[0] }];
    return Array.isArray(items) ? { ...request, items } : null;
  };
  for (let offset = 0; offset < metadata.length; offset += 32) {
    for (const batch of await Promise.all(metadata.slice(offset, offset + 32).map(readBatch))) {
      if (!batch) continue;
      for (const { expirationDate, ...item } of batch.items) {
        if (expirationDate == null || !batch.dates.includes(expirationDate)) continue;
        const key = `${batch.scope}:${expirationDate}`;
        const previous = records.get(key);
        if (!previous || (previous.status !== "success" && item.status === "success")) records.set(key, item);
      }
    }
  }
  return records;
}

function jsonAnswer(body: object) {
  return { status: 200, type: "application/json", bytes: new TextEncoder().encode(JSON.stringify(body)) };
}

/** Batch membership is a scheduling detail: replay the same listing or expiry even when the requests are grouped differently. */
export function createMarketBatchReplay(dir: string) {
  let metadata: Promise<string[]> | undefined;
  let listings: Promise<Map<string, Item>> | undefined;
  let expiries: Promise<Map<string, ExpiryAnswer>> | undefined;
  return async (label: string) => {
    const batch = parseBatch(label);
    if (batch) {
      const records = await (listings ??= (metadata ??= snapshotMetadata(dir)).then((files) => indexListings(dir, files)));
      const items = batch.targets.flatMap((target) => records.get(itemKey(batch.scope, target)) ?? []);
      return items.length ? jsonAnswer({ status: "success", data: { items } }) : null;
    }
    const chains = parseExpiries(label);
    if (!chains) return null;
    const records = await (expiries ??= (metadata ??= snapshotMetadata(dir)).then((files) => indexExpiries(dir, files)));
    const items = chains.dates.flatMap((date) => {
      const item = records.get(`${chains.scope}:${date}`);
      return item ? [{ ...item, expirationDate: date }] : [];
    });
    if (!items.length) return null;
    if (chains.batch) return jsonAnswer({ status: "success", data: { items } });
    const { expirationDate: _date, ...item } = items[0]!;
    return jsonAnswer(item);
  };
}
