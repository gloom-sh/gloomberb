import { expect, test } from "bun:test";
import type { HiringCompanyMoves, HiringPayload } from "../../../api-client/hiring";
import hiringFixture from "./fixtures/hiring.json";
import movesFixture from "./fixtures/hiring-moves.json";
import { hiringModel } from "./model";
import { companyMovesModel } from "./moves-model";

test("HIRE shows one dated open count even when the last Moves read differs", () => {
  const capture = hiringFixture as HiringPayload;
  const moves = movesFixture as HiringCompanyMoves;
  const week = "2026-10-12";
  const prior = { ...capture.latest!, week: "2026-10-05", observedAt: "2026-10-05T07:00:00Z", openCount: 30 };
  const latest = { ...prior, week, observedAt: "2026-10-13T07:00:00Z", openCount: 42, netChange: 12 };
  const movement = { ...moves.week!, week, openRoles: 36, newRoles: 4, closedRoles: 10, measured: false, excluded: ["read_gap"] } satisfies NonNullable<HiringCompanyMoves["week"]>;

  const hiring = hiringModel({ ...capture, latest, series: [prior, latest] });
  const weeklyMoves = companyMovesModel({ ...moves, latest: null, week: movement, weeks: [movement] });

  expect(hiring.figures[0]).toMatchObject({ value: "42", detail: expect.stringContaining("13 Oct 2026") });
  expect(hiring.sections.chart.rows.map(({ values }) => [values.date, values.observedAt, values.open])).toEqual([
    [week, "2026-10-13", 42],
    [prior.week, "2026-10-05", 30],
  ]);
  const row = weeklyMoves.sections.weeks!.rows[0]!.values;
  expect(row).toMatchObject({ week, newRoles: 4, closedRoles: 10, excluded: "Gap between reads" });
  expect(row).not.toHaveProperty("openRoles");
});
