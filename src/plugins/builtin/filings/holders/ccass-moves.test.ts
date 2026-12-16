import { afterEach, describe, expect, test } from "bun:test";
import { apiClient, setCloudApiFetchTransport } from "../../../../api-client";
import type { HkCcassBigChangeRow, HkCcassBigChangesOptions, HkCcassMovesScope } from "../../../../api-client/hk-ccass";
import { getLanguage, setLanguage } from "../../../../i18n";
import { clipKeepingEnd } from "../../../../components/ui/table-layout";
import { createDataTableCsv } from "../../../../components/data-table/export";
import { ccassDay, ccassParticipantCell, ccassStockCell } from "./ccass-display";
import { createCcassMovesLoader, readLatestCcassSession, type CcassMovesClient, type CcassMovesFilters } from "./ccass-moves";

function move(date: string, code: string, partId = "B01955"): HkCcassBigChangeRow {
  return {
    date, code, symbol: `${code}.HK`, stockName: code, stockNameZh: null, partId, ccassId: partId, participantName: partId,
    bucket: "local_broker", prevShares: 1_000, shares: 2_000, deltaShares: 1_000, deltaPct: 1, isDeposit: false,
    isWithdrawal: false, observedAt: `${date}T12:00:00Z`,
  };
}

/** A client that records each read and answers from the given handlers. */
function fakeClient(handlers: {
  overview?: () => Promise<{ topBigChanges: HkCcassBigChangeRow[] }>;
  moves?: (scope: HkCcassMovesScope, options: HkCcassBigChangesOptions) => Promise<{ rows: HkCcassBigChangeRow[]; total: number; latestDate: string | null }>;
}) {
  const reads: Array<{ scope: HkCcassMovesScope; options: Omit<HkCcassBigChangesOptions, "signal"> } | "overview"> = [];
  const client: CcassMovesClient = {
    getHkCcassOverview: () => {
      reads.push("overview");
      return handlers.overview?.() ?? Promise.reject(new Error("no overview"));
    },
    getHkCcassBigChanges: (scope, { signal: _signal, ...options }) => {
      reads.push({ scope, options });
      return handlers.moves?.(scope, options) ?? Promise.reject(new Error("no moves"));
    },
  };
  return { client, reads };
}

const page = { signal: new AbortController().signal, force: false };
const allMoves: CcassMovesFilters = { depositsOnly: false, minMove: "0.25", code: null };

describe("CCASS moves scope", () => {
  afterEach(() => setCloudApiFetchTransport(null));

  test("the latest session is the overview's first verified move, and its pages ask for that date", async () => {
    const { client, reads } = fakeClient({
      overview: async () => ({ topBigChanges: [move("2026-11-27", "0976"), move("2026-11-26", "0700")] }),
      moves: async (_scope, { offset = 0 }) => ({
        rows: offset === 0 ? [move("2026-11-27", "0976"), move("2026-11-27", "3153")] : [move("2026-11-27", "7266")],
        total: 3,
        latestDate: "2026-11-27",
      }),
    });
    const session = await readLatestCcassSession(client);
    expect(session).toEqual({ date: "2026-11-27" });

    const load = createCcassMovesLoader(client, { date: session.date! }, { depositsOnly: true, minMove: "1", code: "0976" }, 2);
    const first = await load({ ...page, offset: 0 });
    expect(first).toMatchObject({ hasMore: true, nextOffset: 2, total: 3 });
    const second = await load({ ...page, offset: first.nextOffset! });
    expect(second).toMatchObject({ hasMore: false, nextOffset: 3 });
    // Every page, deposits, size and code included, keeps the session it opened on.
    expect(reads).toEqual([
      "overview",
      { scope: { date: "2026-11-27" }, options: { depositsOnly: true, minPct: 1, code: "0976", limit: 2, offset: 0 } },
      { scope: { date: "2026-11-27" }, options: { depositsOnly: true, minPct: 1, code: "0976", limit: 2, offset: 2 } },
    ]);
  });

  test("all history is read without a date, and only when asked for", async () => {
    const { client, reads } = fakeClient({
      moves: async () => ({ rows: [move("2026-11-27", "0976"), move("2019-03-01", "0700")], total: 2, latestDate: "2026-11-27" }),
    });
    const history = await createCcassMovesLoader(client, "history", allMoves)({ ...page, offset: 0 });
    expect(history.rows.map((row) => row.date)).toEqual(["2026-11-27", "2019-03-01"]);
    expect(reads).toEqual([{ scope: "history", options: { depositsOnly: false, minPct: undefined, code: undefined, limit: 150, offset: 0 } }]);
  });

  test("the client sends a session's date and page, and leaves the date out only for all history", async () => {
    const asked: URL[] = [];
    setCloudApiFetchTransport(async (input) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/cloud/hk-ccass/big-changes")) asked.push(url);
      return Response.json({ rows: [], total: 0, latestDate: "2026-11-27" });
    });
    await apiClient.getHkCcassBigChanges({ date: "2026-11-27" }, { depositsOnly: true, limit: 150, offset: 150 });
    await apiClient.getHkCcassBigChanges("history", { limit: 150 });
    // The old form, which names no scope, reads every session as it did.
    await apiClient.getHkCcassBigChanges({ depositsOnly: true, limit: 50 });
    const params = asked.map((url) => Object.fromEntries(url.searchParams));
    expect(params).toEqual([
      { date: "2026-11-27", depositsOnly: "true", limit: "150", offset: "150" },
      { limit: "150" },
      { depositsOnly: "true", limit: "50" },
    ]);
  });

  test("no verified move on record is no session, and an empty session is a valid empty list", async () => {
    const { client, reads } = fakeClient({
      overview: async () => ({ topBigChanges: [] }),
      moves: async () => ({ rows: [], total: 0, latestDate: "2026-11-27" }),
    });
    expect(await readLatestCcassSession(client)).toEqual({ date: null });
    expect(reads).toEqual(["overview"]);
    const empty = await createCcassMovesLoader(client, { date: "2026-11-27" }, { ...allMoves, depositsOnly: true })({ ...page, offset: 0 });
    expect(empty).toMatchObject({ rows: [], total: 0, hasMore: false });
  });

  test("a failed or unreadable answer is a failure, never zero moves or another session's", async () => {
    const failing = fakeClient({ moves: async () => { throw new Error("502 Bad Gateway"); } });
    await expect(createCcassMovesLoader(failing.client, "history", allMoves)({ ...page, offset: 0 })).rejects.toThrow("502");
    // A later page that fails rejects too, so the list keeps what it loaded and can ask again.
    await expect(createCcassMovesLoader(failing.client, { date: "2026-11-27" }, allMoves)({ ...page, offset: 150 })).rejects.toThrow("502");

    const unreadable = fakeClient({ moves: async () => ({ total: 4, latestDate: null }) as never });
    await expect(createCcassMovesLoader(unreadable.client, { date: "2026-11-27" }, allMoves)({ ...page, offset: 0 })).rejects.toThrow();

    const otherDay = fakeClient({ moves: async () => ({ rows: [move("2026-11-26", "0700")], total: 1, latestDate: "2026-11-27" }) });
    await expect(createCcassMovesLoader(otherDay.client, { date: "2026-11-27" }, allMoves)({ ...page, offset: 0 })).rejects.toThrow();
  });

  test("an overview that fails or names no calendar day fails the session, and reads no moves in its place", async () => {
    const down = fakeClient({ overview: async () => { throw new Error("503 Service Unavailable"); } });
    await expect(readLatestCcassSession(down.client)).rejects.toThrow("503");
    expect(down.reads).toEqual(["overview"]);

    const garbled = fakeClient({ overview: async () => ({ topBigChanges: [move("2026-02-30", "0700")] }) });
    await expect(readLatestCcassSession(garbled.client)).rejects.toThrow();
    const missing = fakeClient({ overview: async () => ({}) as never });
    await expect(readLatestCcassSession(missing.client)).rejects.toThrow();
    expect([...garbled.reads, ...missing.reads]).toEqual(["overview", "overview"]);
  });
});

test("CCASS keeps both Connect routes distinguishable on narrow rows and exports the original names", () => {
  const language = getLanguage();
  const name = "CHINA SECURITIES DEPOSITORY AND CLEARING";
  const stock = { stockName: "TENCENT", stockNameZh: "騰訊控股", symbol: "0700.HK" };
  const items = ["A00003", "A00004"];
  const csv = () => createDataTableCsv({
    columns: [
      { id: "stock", label: "STOCK", width: 16, align: "left" },
      { id: "participant", label: "PARTICIPANT", width: 16, align: "left" },
    ],
    items,
    renderCell: (id, column) => column.id === "stock" ? ccassStockCell(stock) : ccassParticipantCell(name, id),
  });
  try {
    setLanguage("en");
    const original = csv();
    setLanguage("zh-CN");
    expect(ccassStockCell(stock).text).toBe(stock.stockNameZh);
    expect(ccassStockCell({ ...stock, stockNameZh: " " }).text).toBe(stock.stockName);
    expect(ccassStockCell({ ...stock, stockNameZh: null, stockName: "" }).text).toBe(stock.symbol);
    const clipped = items.map((id) => {
      const cell = ccassParticipantCell(name, id);
      return clipKeepingEnd(cell.text, 16, cell.keepEnd);
    });
    expect(clipped[0]).toContain("沪");
    expect(clipped[1]).toContain("深");
    expect(csv()).toBe(original);
  } finally {
    setLanguage(language);
  }
});

test("CCASS dates keep day-first report text and an ISO CSV value in both languages", () => {
  const language = getLanguage();
  const day = "2026-12-15";
  try {
    for (const locale of ["en", "zh-CN"] as const) {
      setLanguage(locale);
      const cell = ccassDay(day);
      expect(cell.text).toBe(locale === "en" ? "15 Dec 2026" : day);
      expect(cell.reportText ?? cell.text).toBe("15 Dec 2026");
      const csv = createDataTableCsv({
        columns: [{ id: "date", label: "DATE", width: 12, align: "left" }],
        items: [day],
        renderCell: ccassDay,
      });
      expect(csv.trim().split(/\r?\n/)).toEqual(["DATE", day]);
    }
  } finally {
    setLanguage(language);
  }
});
