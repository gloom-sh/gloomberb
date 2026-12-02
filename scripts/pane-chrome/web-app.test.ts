import { expect, test } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { createReplay } from "./web-app";

test("offline capture replays the same quote for a listing independently of batch membership and order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quote-replay-"));
  try {
    const us = { symbol: "ABC", exchange: "NYSE" };
    const uk = { symbol: "ABC", exchange: "LSE" };
    const other = { symbol: "XYZ", exchange: "NASDAQ" };
    const label = (targets: typeof us[], mode = "cache-first") => `POST /api/market/quotes/batch\n${JSON.stringify({ targets, mode })}`;
    const quote = (target: typeof us, price: number) => ({ ...target, status: "success", data: { price } });
    const nyse = quote(us, 10), lse = quote(uk, 20);
    const store = async (key: string, items: unknown[]) => {
      const file = join(dir, new Bun.CryptoHasher("sha256").update(key).digest("hex").slice(0, 40));
      await Bun.write(`${file}.json`, JSON.stringify({ status: 200, type: "application/json", label: key }));
      await Bun.write(`${file}.body`, JSON.stringify({ status: "success", data: { items } }));
    };
    await store(label([us, other]), [nyse, { ...other, status: "empty", data: null }]);
    await store(label([uk]), [lse]);
    await store(label([us], "refresh"), [quote(us, 15)]);
    const replay = createReplay(dir, { offline: true, stableQuoteBatches: true });
    const load = () => { throw new Error("offline replay must not fetch"); };
    const lookup = (key: string) => replay.read(key, load);
    const items = async (key: string) => JSON.parse(new TextDecoder().decode((await lookup(key)).bytes)).data.items;

    expect(await items(label([uk, us]))).toEqual([lse, nyse]);
    expect(await items(label([us]))).toEqual([nyse]);
    expect(await items(label([uk, us], "refresh"))).toEqual([quote(us, 15)]);
    expect(await items(label([other, us]))).toEqual([{ ...other, status: "empty", data: null }, nyse]);
    expect((await lookup(label([{ ...us, exchange: "ASX" }]))).status).toBe(503);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
