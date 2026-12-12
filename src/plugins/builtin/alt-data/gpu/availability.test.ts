import { expect, test } from "bun:test";
import { studyAvailability } from "./availability";

test("availability studies count unique observed hours and score without seeing the target", () => {
  const point = (day: number, availability: string | null, minute = 5) => ({
    availability, pricePerGpuHr: 1.5, observedAt: new Date(Date.UTC(2026, 11, day, 9, minute)).toISOString(),
  });
  const result = studyAvailability([
    point(4, "unavailable"), point(4, "available", 1), point(1, "available"), point(2, "available"), point(3, "available"),
    point(5, "unavailable"), point(6, null), point(7, "pooled: Low"), { ...point(8, "available"), provenance: "archive" },
  ]);
  expect(result.checks).toBe(5);
  expect(result.trials).toBe(1);
  expect(result.brier).toBe(1);
  expect(result.rows[0]?.weekends).toBe(0);
  expect(result.rows[0]?.weekdays).toBe(75);
  expect(studyAvailability([point(1, null)]).available).toBeNull();
});
