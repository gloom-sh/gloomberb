import { describe, expect, test } from "bun:test";
import type { ASKGToolRow, ASKGTurn } from "./model";
import type { JsonValue } from "./protocol";
import {
  answerSourcesByTurn,
  answerText,
  answerWithSourceLinks,
  formatSourceCommand,
  linkCitations,
  type ASKGAnswerSource,
  type ASKGSourceResolver,
  type ASKGSourceTarget,
} from "./sources";

// A transcript read opens CALLS on its ticker and quarter; the section it read
// is no option the pane draws, so reads of two sections open the same pane.
const resolver: ASKGSourceResolver = {
  target(row): ASKGSourceTarget {
    if (row.name !== "calls" || !row.args) return { kind: "none" };
    const options: Record<string, string> = row.args.quarter ? { quarter: String(row.args.quarter) } : {};
    return {
      kind: "pane",
      command: { code: "CALLS", arg: String(row.args.symbol), options },
      label: "Earnings Calls",
      icon: "",
    };
  },
};

function read(ref: number, name: string, args: Record<string, JsonValue>): ASKGToolRow {
  return {
    toolCallId: `call-${ref}`,
    name,
    argumentSummary: "",
    args,
    ref,
    writeTier: "read",
    origin: "client",
    status: "ok",
    requiresConfirmation: false,
    expanded: false,
  };
}

const section = (ref: number, name: string) => read(ref, "calls", { symbol: "HSBC", quarter: "2026Q3", section: name });

function turn(answer: string, tools: ASKGToolRow[]): ASKGTurn {
  return { id: answer, remoteTurnId: null, prompt: "", answer, tools, status: "complete", error: null, startedAt: 0 };
}

/** Each chip as `number cites: command`, the way a reader tells them apart. */
function chips(sources: readonly ASKGAnswerSource[]): string[] {
  return sources.map((source) => {
    const opens = source.target.kind === "pane" ? formatSourceCommand(source.target.command) : source.row ? source.row.name : "not found";
    return `${source.ref} [${source.cites.join(",")}]: ${opens}`;
  });
}

describe("answer sources, one per pane they open", () => {
  test("plain copy keeps every paragraph and the displayed citations without the source list", () => {
    const answer = "  Guidance [9](gloom-source:3)[4].\n[[chart:trend]]\n\nMore [[pane:GP HSBC]] detail.  ";
    const [sources] = answerSourcesByTurn([turn(answer, [section(3, "summary"), section(4, "qa")])], resolver);
    const plain = "Guidance [1].\n\nMore detail.";
    expect(answerText(answer, sources!)).toBe(plain);
    expect(answerWithSourceLinks(answer, sources!, () => ({ label: "[1] Calls", url: "https://example.com" })))
      .toBe(`${plain}\n\n[1] Calls https://example.com`);
    expect(answerText("One.\n\nTwo.", [])).toBe("One.\n\nTwo.");
  });

  test("reads that open one pane are one chip, cited by its number once", () => {
    const answer = "Revenue fell [1]. Guidance held [3][4]. Risks [5, 6], and capital [6].";
    const [sources] = answerSourcesByTurn([turn(answer, [
      read(1, "calls", { symbol: "HSBC", view: "transcripts" }),
      read(2, "calls", { symbol: "HSBC", view: "upcoming" }),
      section(3, "summary"), section(4, "guidance"), section(5, "risks"), section(6, "qa"),
    ])], resolver);
    expect(chips(sources!)).toEqual(["1 [1]: CALLS HSBC", "2 [3,4,5,6]: CALLS HSBC --quarter 2026Q3"]);
    expect(linkCitations(answer, sources!)).toBe(
      "Revenue fell [ 1 ](gloom-source:1). Guidance held [ 2 ](gloom-source:2). "
      + "Risks [ 2 ](gloom-source:2), and capital [ 2 ](gloom-source:2).",
    );
    expect(answerText(answer, sources!)).toBe("Revenue fell [1]. Guidance held [2]. Risks [2], and capital [2].");
  });

  test("a group keeps the numbers no citation beside it shows, in any form", () => {
    const answer = "Margins [3, 5, 7]; buybacks [3], [4] and [4] [7]; dividend [8][3].";
    const [sources] = answerSourcesByTurn([turn(answer, [
      section(3, "summary"), section(4, "qa"), section(5, "risks"),
      read(7, "news.stories", { query: "HSBC" }), read(8, "news.stories", { query: "HSBC buyback" }),
    ])], resolver);
    expect(chips(sources!)).toEqual(["1 [3,5,4]: CALLS HSBC --quarter 2026Q3", "2 [7]: news.stories", "3 [8]: news.stories"]);
    expect(answerText(answer, sources!)).toBe("Margins [1, 2]; buybacks [1] and [1] [2]; dividend [3][1].");
    // A source that opens nothing is a square too, under a link that is not pressed.
    expect(linkCitations(answer, sources!)).toBe(
      "Margins [ 1 ](gloom-source:1)[ 2 ](gloom-cited:2); buybacks [ 1 ](gloom-source:1) and [ 1 ](gloom-source:1) [ 2 ](gloom-cited:2); "
      + "dividend [ 3 ](gloom-cited:3)[ 1 ](gloom-source:1).",
    );
  });

  test("a follow-up shows an earlier answer's source by the number it had there", () => {
    const first = turn("Shares rose [2], after results [1].", [
      read(1, "calls", { symbol: "HSBC", view: "transcripts" }),
      section(2, "summary"),
    ]);
    const second = turn("The call [3][2] said more [4], as before [1].", [
      section(3, "guidance"),
      read(4, "calls", { symbol: "BARC", view: "transcripts" }),
    ]);
    const [one, two] = answerSourcesByTurn([first, second], resolver);
    expect(chips(one!)).toEqual(["1 [2]: CALLS HSBC --quarter 2026Q3", "2 [1]: CALLS HSBC"]);
    expect(chips(two!)).toEqual(["1 [3,2]: CALLS HSBC --quarter 2026Q3", "3 [4]: CALLS BARC", "2 [1]: CALLS HSBC"]);
    expect(answerText(second.answer, two!)).toBe("The call [1] said more [3], as before [2].");
  });

  test("a number no read carries, or reads no pane shows, merge only when they are the same read", () => {
    const answer = "Flows [8][9], posts [5][6], and stories [10][11].";
    const [sources] = answerSourcesByTurn([turn(answer, [
      read(5, "social.ticker_posts", { ticker: "HSBC" }),
      read(6, "social.ticker_posts", { ticker: "BARC" }),
      read(10, "news.stories", { query: "HSBC", limit: 5 }),
      read(11, "news.stories", { limit: 5, query: "HSBC" }),
    ])], resolver);
    expect(chips(sources!)).toEqual([
      "1 [8]: not found", "2 [9]: not found",
      "3 [5]: social.ticker_posts", "4 [6]: social.ticker_posts",
      "5 [10,11]: news.stories",
    ]);
    expect(answerText(answer, sources!)).toBe("Flows [1][2], posts [3][4], and stories [5].");
  });
});
