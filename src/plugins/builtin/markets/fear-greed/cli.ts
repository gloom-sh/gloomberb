import { CLI_COMMAND_GROUPS } from "../../../../cli/help";
import { rowsFreshness } from "../../../../cli/freshness";
import { humanizeCliKey } from "../../../../cli/result";
import type { CliCommandDef } from "../../../../types/plugin";
import { loadFearGreed } from "./cache";
import { formatScore } from "./format";

const SCORE_KEYS = new Set(["score", "previousClose", "previousWeek", "previousMonth", "previousYear"]);
/** Whole-number gauge score matching `fn FNG`; missing values stay empty. */
const wholeScore = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? formatScore(value) : "";

// Without the pane cache attached, this fetches a fresh reading for the command.
export const fearGreedCliCommand: CliCommandDef = {
  name: "fear-greed",
  description: "Fetch CNN Fear & Greed gauge data",
  help: { group: CLI_COMMAND_GROUPS.markets },
  async execute(_args, ctx) {
    const { data, stale } = await loadFearGreed(ctx.cliOptions.refresh);
    const rows = [{
      score: data.overall.score,
      rating: data.overall.rating,
      updatedAt: data.overall.updatedAt?.toISOString() ?? "",
      previousClose: data.overall.previousClose,
      previousWeek: data.overall.previousWeek,
      previousMonth: data.overall.previousMonth,
      previousYear: data.overall.previousYear,
    }];
    ctx.printResult({
      data: rows,
      freshness: rowsFreshness(rows, { source: "CNN", publisher: "CNN", status: stale ? "stale" : "not-a-feed", basis: "published index" }),
      metadata: {
        indicators: data.indicators.map((indicator) => ({
          id: indicator.definition.id,
          score: indicator.score,
          rating: indicator.rating,
        })),
      },
    }, {
      // Whole scores in the text table match `fn FNG`; exports keep full numeric precision.
      textColumns: Object.keys(rows[0]!).map((key) => ({ key, header: humanizeCliKey(key),
        ...(SCORE_KEYS.has(key) ? { align: "right" as const, format: wholeScore } : {}) })),
    });
  },
};
