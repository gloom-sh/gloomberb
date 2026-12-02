import { readdir, readFile } from "fs/promises";
import { join } from "path";

const QUOTES = "POST /api/market/quotes/batch\n";

interface Target { symbol: string; exchange?: string }
interface Item extends Target { status: string }

function parseBatch(label: string): { scope: string; targets: Target[] } | null {
  if (!label.startsWith(QUOTES)) return null;
  let body: Record<string, unknown> | null;
  try { body = JSON.parse(label.slice(QUOTES.length)); } catch { return null; }
  if (!body) return null;
  const { targets, ...options } = body;
  if (!Array.isArray(targets) || !targets.every((target) => typeof target?.symbol === "string")) return null;
  return { scope: JSON.stringify(Object.entries(options).sort()), targets };
}

function itemKey(scope: string, { symbol, exchange }: Target): string {
  return JSON.stringify([scope, symbol, exchange || ""]);
}

async function indexQuotes(dir: string): Promise<Map<string, Item>> {
  const files = await readdir(dir).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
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
  const metadata = files.filter((file) => /^[\da-f]{40}\.json$/.test(file)).sort();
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

/** Batch membership is a scheduling detail. Serve one answer per recorded listing and request mode, even on an exact batch hit. */
export function createQuoteBatchReplay(dir: string) {
  let index: Promise<Map<string, Item>> | undefined;
  return async (label: string) => {
    const batch = parseBatch(label);
    if (!batch) return null;
    const records = await (index ??= indexQuotes(dir));
    const items = batch.targets.flatMap((target) => records.get(itemKey(batch.scope, target)) ?? []);
    if (items.length === 0) return null;
    return { status: 200, type: "application/json", bytes: new TextEncoder().encode(JSON.stringify({ status: "success", data: { items } })) };
  };
}
