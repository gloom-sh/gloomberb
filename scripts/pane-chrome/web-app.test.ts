import { expect, test } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { createReplay } from "./web-app";

async function store(dir: string, label: string, body: object) {
  const file = join(dir, new Bun.CryptoHasher("sha256").update(label).digest("hex").slice(0, 40));
  await Bun.write(`${file}.json`, JSON.stringify({ status: 200, type: "application/json", label }));
  await Bun.write(`${file}.body`, JSON.stringify(body));
}

const load = () => { throw new Error("offline replay must not fetch"); };
const decode = (answer: { bytes: Uint8Array }) => JSON.parse(new TextDecoder().decode(answer.bytes));

test("offline capture replays the same quote for a listing independently of batch membership and order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quote-replay-"));
  try {
    const us = { symbol: "ABC", exchange: "NYSE" };
    const uk = { symbol: "ABC", exchange: "LSE" };
    const other = { symbol: "XYZ", exchange: "NASDAQ" };
    const label = (targets: typeof us[], mode = "cache-first") => `POST /api/market/quotes/batch\n${JSON.stringify({ targets, mode })}`;
    const quote = (target: typeof us, price: number) => ({ ...target, status: "success", data: { price } });
    const nyse = quote(us, 10), lse = quote(uk, 20);
    const batch = (items: unknown[]) => ({ status: "success", data: { items } });
    const financials = (targets: typeof us[]) => label(targets).replace("/quotes/", "/financials/");
    const fundamentals = { ...us, status: "success", data: { marketCap: 500 } };
    await store(dir, label([us, other]), batch([nyse, { ...other, status: "empty", data: null }]));
    await store(dir, label([uk]), batch([lse]));
    await store(dir, label([us], "refresh"), batch([quote(us, 15)]));
    await store(dir, financials([us, uk]), batch([fundamentals]));
    const replay = createReplay(dir, { offline: true, stableMarketBatches: true });
    const lookup = (key: string) => replay.read(key, load);
    const items = async (key: string) => decode(await lookup(key)).data.items;

    expect(await items(label([uk, us]))).toEqual([lse, nyse]);
    expect(await items(label([us]))).toEqual([nyse]);
    expect(await items(label([uk, us], "refresh"))).toEqual([quote(us, 15)]);
    expect(await items(label([other, us]))).toEqual([{ ...other, status: "empty", data: null }, nyse]);
    expect(await items(financials([us]))).toEqual([fundamentals]);
    expect((await lookup(label([{ ...us, exchange: "ASX" }]))).status).toBe(503);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("offline capture replays the same option expiry whether it was kept alone or in a batch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "expiry-replay-"));
  try {
    const solo = (date: number, exchange = "NASDAQ") => `GET /api/market/options?symbol=ABC&exchange=${exchange}&expirationDate=${date}\n`;
    const batch = (dates: string) => `GET /api/market/options/batch?symbol=ABC&expirationDates=${dates}&exchange=NASDAQ\n`;
    const first = { status: "success", data: { calls: [{ strike: 100 }] } };
    const second = { status: "success", data: { calls: [{ strike: 110 }] } };
    await store(dir, solo(123), first);
    await store(dir, batch("456%2C789"), { status: "success", data: { items: [{ ...second, expirationDate: 456 }] } });
    const replay = createReplay(dir, { offline: true, stableMarketBatches: true });

    expect(decode(await replay.read(batch("456%2C123"), load)).data.items).toEqual([
      { ...second, expirationDate: 456 }, { ...first, expirationDate: 123 },
    ]);
    expect(decode(await replay.read(solo(456), load))).toEqual(second);
    expect((await replay.read(solo(456, "NYSE"), load)).status).toBe(503);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
