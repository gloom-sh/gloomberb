import { afterEach, expect, test } from "bun:test";
import { TextBufferRenderable, type Renderable } from "@opentui/core";
import { act, useCallback, useMemo, useState } from "react";
import { apiClient, setCloudApiFetchTransport } from "../../../../api-client";
import { verifiedUser } from "../../../../test-support/cloud-api";
import { createTestJobsSummary } from "../../../../test-support/jobs";
import { createTestPaneConfig, TestPaneProvider } from "../../../../test-support/pane";
import { createTestPluginRuntime } from "../../../../test-support/plugin-runtime";
import { createTestTicker } from "../../../../test-support/ticker";
import { createOpenTuiTestHarness, settleFrame } from "../../../../renderers/opentui/test-utils";
import { appReducer, createInitialState, type AppAction, type AppState } from "../../../../state/app/context";
import { resetJobsCache } from "./client";
import { JOBS_PANE_ID, JobsPane } from "./pane";

const tui = createOpenTuiTestHarness();
const PANE = "jobs:ACME";
const runtime = createTestPluginRuntime();

// A company in its first week of reads: too few days for the open-roles line, so the band shows posting ages.
const AGES = [
  { id: "d7", label: "Under a week", count: 2100 },
  { id: "d14", label: "1-2 weeks", count: 1400 },
  { id: "d30", label: "2-4 weeks", count: 900 },
  { id: "d90", label: "1-3 months", count: 700 },
  { id: "d180", label: "3-6 months", count: 400 },
  { id: "d365", label: "6-12 months", count: 220 },
];
const summary = createTestJobsSummary({
  series: createTestJobsSummary().series.slice(-3),
  ageBuckets: AGES,
});

afterEach(() => {
  setCloudApiFetchTransport(null);
  apiClient.setSessionToken(null);
  resetJobsCache();
});

function Harness({ width, height }: { width: number; height: number }) {
  const [paneState, setPaneState] = useState<AppState["paneState"]>({});
  const base = useMemo(() => ({
    ...createInitialState(createTestPaneConfig("/tmp/gloom-jobs-pane-unused", {
      paneId: JOBS_PANE_ID, instanceId: PANE, binding: { kind: "fixed", symbol: "ACME" },
    })),
    tickers: new Map([["ACME", createTestTicker("ACME", "Acme Systems")]]),
  }), []);
  const state = useMemo(() => ({ ...base, paneState }), [base, paneState]);
  const dispatch = useCallback((action: AppAction) => setPaneState((current) => appReducer({ ...base, paneState: current }, action).paneState), [base]);
  return (
    <TestPaneProvider state={state} dispatch={dispatch} paneId={PANE} pluginId="jobs" runtime={runtime}>
      <JobsPane focused width={width} height={height} />
    </TestPaneProvider>
  );
}

/** The company's Seniority tab, signed in on Pro, its summary answered here. */
async function openSeniority(width: number, height: number): Promise<string> {
  apiClient.setSessionToken("jobs-pane-test");
  apiClient.restoreCachedUser({ ...verifiedUser, plan: "pro", effectivePlan: "pro" } as never);
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (/\/jobs\/ACME\/postings/.test(path)) return Response.json({ postings: [], total: summary.recent.length });
    if (/\/jobs\/ACME$/.test(path)) return Response.json(summary);
    return Response.json({ message: "Not served here" }, { status: 404 });
  });
  await act(async () => { await tui.render(<Harness width={width} height={height} />, { width, height }); });
  await act(async () => { await settleFrame(tui.setup(), 20); });
  const lines = tui.frame().split("\n");
  const row = lines.findIndex((line) => /\bSeniority\b/.test(line));
  expect(row).toBeGreaterThan(0);
  await act(async () => { await tui.setup().mockMouse.click(lines[row]!.search(/\bSeniority\b/) + 2, row); });
  await act(async () => { await settleFrame(tui.setup(), 12); });
  return tui.frame();
}

/** The frame once the section under the tabs is scrolled to its end with the wheel. */
async function scrollToEnd(): Promise<string> {
  const lines = tui.frame().split("\n");
  const below = lines.findIndex((line) => /\bSeniority\b/.test(line)) + 2;
  for (let turn = 0; turn < 40; turn += 1) {
    await act(async () => { await tui.setup().mockMouse.scroll(10, below, "down"); });
  }
  await act(async () => { await settleFrame(tui.setup(), 8); });
  return tui.frame();
}

const count = (frame: string, text: RegExp) => frame.match(new RegExp(text.source, "gi"))?.length ?? 0;
const HEADING = /Open roles by posting age/;

/** The posting-age headings drawn, on screen or scrolled out of it: the band's and Seniority's. */
function headings(): number {
  let found = 0;
  const visit = (node: Renderable) => {
    if (node instanceof TextBufferRenderable && new RegExp(HEADING.source, "i").test(node.plainText)) found += 1;
    for (const child of node.getChildren()) visit(child);
  };
  visit(tui.setup().renderer.root);
  return found;
}

test("a first-week company's posting ages show once, in the band, when they fit it", async () => {
  const frame = await openSeniority(80, 40);
  expect(count(frame, HEADING)).toBe(1);
  expect(headings()).toBe(1);
  for (const age of AGES) expect(count(frame, new RegExp(age.label))).toBe(1);
  expect(count(frame, /\bolder\b/)).toBe(0);
});

test("a band too short for every posting age ends in one older row, and Seniority lists them all once", async () => {
  const top = await openSeniority(80, 20);
  // The band: the ages that fit, then one row for the rest, the last two summed.
  expect(count(top, HEADING)).toBe(1);
  expect(count(top, /\bolder\b/)).toBe(1);
  expect(top).toMatch(/older\s+\S+\s+620\s+11%/);
  expect(count(top, /6-12 months/)).toBe(0);

  // Under the tabs the Seniority section scrolls to its end, where every age is listed once more, whole.
  const end = await scrollToEnd();
  expect(headings()).toBe(2);
  expect(count(end, /\bolder\b/)).toBe(1);
  expect(count(end, /3-6 months/)).toBe(1);
  expect(count(end, /6-12 months/)).toBe(1);
  expect(end).toMatch(/6-12 months\s+\S+\s+220\s+3\.8%/);
});
