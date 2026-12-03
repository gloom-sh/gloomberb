import { expect, test } from "bun:test";
import type { CloudAltLocalNewsPayload } from "../api-client/altdata";
import { RegionalNewsCache } from "./regional-cache";

test("regional reads keep the access fields and discard results from a previous display scope", async () => {
  let scope: string | null = "sample-pro";
  const cache = new RegionalNewsCache(() => scope);
  const pro = cache.current();
  const signal = new AbortController().signal;
  const delayed = Promise.withResolvers<CloudAltLocalNewsPayload>();
  const stale = cache.load(pro, "JP", signal, () => delayed.promise);
  const full = { asOf: "2026-02-01", pro: true, locked: 0, total: 0, countries: ["JP"], items: [] };
  scope = null;
  expect(cache.current()).not.toBe(pro);
  scope = "sample-free";
  const free = cache.current();
  const preview = { ...full, pro: false, locked: 8, total: 8 };
  expect(await cache.load(free, "JP", signal, async () => preview)).toEqual(preview);
  delayed.resolve(full);
  expect(await stale).toBeNull();
  expect(await cache.load(free, "JP", signal, async () => { throw new Error("Expected a cache hit"); })).toEqual(preview);
  expect(cache.read(free, "MY")).toBeNull();
  scope = "sample-pro";
  expect(cache.read(cache.current(), "JP")).toBeNull();
});
