/** @jsxImportSource react */
/**
 * Panes for the layout checks (layout-checks.ts): one per shared component
 * that sets text or scrolls content (the stack detail reader, the article
 * reader, markdown, prose paragraphs, a table, and a page with a table as tall
 * as its rows and label and value rows, a series list beside its detail
 * under a query bar), plus the real Changelog pane, whose open items read
 * through the detail reader, the Calls pane on an invented earnings call with
 * its recording, and Ask Gloom, RISK and EK on an invented answer and invented
 * filings, and Hiring on an invented company's roles. Every release, article,
 * call, answer and filing is invented, and nothing is fetched: the release feed
 * and Gloom Cloud's reads are answered in the page, signed in on a Pro plan.
 *
 * Scenario options (query string, after `scenario=layout`): `pane=<id>`
 * (changelog, calls, askg, risk, ek, jobs, reader, markdown, prose, inline, list, or a pane of the main
 * fixture such as table or chart-bar), `audio=<url>` (the recording the call
 * plays, `none` for a call without one), `calls=calendar` or `calls=META`
 * (the Calls pane alone or on one company, over a production-like day of
 * calls) and `mode=dock` or
 * `mode=float`; a floating pane takes most of the window at a size that is not
 * a whole number of cells.
 */
import { useMemo, useRef, useState } from "react";
import { useAppDispatch, useAppStateRef } from "../../src/state/app/context";
import { SeriesListDetail, useSeriesList } from "../../src/plugins/builtin/shared/series-list-detail";
import { DetailScrollBody } from "../../src/components/ui/detail-scroll-body";
import { BulletList, Prose } from "../../src/components/ui/prose";
import { KeyValueRow } from "../../src/components/ui/display";
import { DataTableView } from "../../src/components/data-table/view";
import { buildSectionedRows, isSectionedItemRow, renderSectionedRowHeader, sectionedRowsHeight, type SectionedRow } from "../../src/components/data-table/sections";
import { MarkdownText } from "../../src/components/markdown-text";
import { ArticleReader } from "../../src/components/reader/article-reader";
import { parseArticle } from "../../src/components/reader/article-text";
import { changelogModule } from "../../src/plugins/builtin/app/changelog";
import { EarningsCallsPane } from "../../src/plugins/builtin/equities/earnings-calls/pane";
import { ASKGPane } from "../../src/plugins/builtin/cloud/askg/pane";
import { askgConversationListStore } from "../../src/plugins/builtin/cloud/askg/conversation-store";
import { RiskFactorsPane } from "../../src/plugins/builtin/filings/risk-factors/pane";
import { FilingEventsPane } from "../../src/plugins/builtin/filings/filing-events/pane";
import { JobsPane } from "../../src/plugins/builtin/alt-data/jobs/pane";
import { createTestJobsSummary } from "../../src/test-support/jobs";
import { apiClient, setCloudApiFetchTransport, type CloudEarningsCallPayload, type CloudEarningsTranscriptPayload, type CloudTranscriptTurnPayload } from "../../src/api-client";
import { setSharedRegistryForTests, type PluginRegistry } from "../../src/plugins/registry";
import { PluginRenderProvider } from "../../src/plugins/runtime";
import { createTestPluginRuntime } from "../../src/test-support/plugin-runtime";
import { WEB_CELL_HEIGHT, WEB_CELL_WIDTH } from "../../src/theme/font-scale";
import type { LayoutConfig } from "../../src/types/config";
import type { PaneProps } from "../../src/types/plugin";
import type { ScrollBoxRenderable } from "../../src/ui";
import { Box, useUiCapabilities } from "../../src/ui";
import { setHttpFetchTransport } from "../../src/utils/http-transport";
import { registerBuiltinCloudPromptUi } from "../../src/plugins/builtin/cloud/prompt-ui";

registerBuiltinCloudPromptUi();

const SENTENCES = [
  "The registry lists a two-arm study of a home exercise program for adults recovering from a long hospital stay.",
  "Participants are assigned at random to the program or to the usual follow-up, and both groups keep their regular care.",
  "The main outcome is the distance walked in six minutes at twelve weeks, measured by staff who do not know the assignment.",
  "Secondary outcomes include grip strength, a quality of life questionnaire, readmissions and the number of falls reported.",
  "The sponsor expects to enrol participants at four sites and to report results a year after the last visit.",
  "Visits take place at the start, at six weeks and at twelve weeks, with a phone call between them.",
];

const RELEASE_BODY = [
  "## Highlights",
  "",
  ...Array.from({ length: 6 }, (_, index) => `- **An invented change ${index + 1}.** ${SENTENCES[index % SENTENCES.length]} ${SENTENCES[(index + 1) % SENTENCES.length]} (#${1700 + index})`),
  "",
  "## Also in this release",
  "",
  ...Array.from({ length: 8 }, (_, index) => `- ${SENTENCES[(index + 2) % SENTENCES.length]} (#${1720 + index})`),
  "",
  "[Full diff](https://example.invalid/compare/v0.9.8...v0.9.9)",
].join("\n");

/** The invented version's summary, its title long enough to wrap in a narrow pane. */
const SUMMARIES = [
  "# Changelog",
  "",
  "## 0.9: An invented version, its title long enough to wrap where the pane is narrow",
].join("\n");

const RELEASES = Array.from({ length: 6 }, (_, index) => ({
  id: 9000 + index,
  tag_name: `v0.9.${9 - index}`,
  name: `v0.9.${9 - index} An invented release`,
  body: RELEASE_BODY,
  html_url: `https://example.invalid/releases/${index}`,
  published_at: new Date(Date.UTC(2026, 9, 12 - index)).toISOString(),
  draft: false,
  prerelease: false,
}));

/** Answers the release feed in the page; anything else fails. */
export function installLayoutFetches(params?: URLSearchParams): void {
  if (params?.get("pane") === "calls") installCallFetches(params);
  // Ask is also a full view over any of these layouts (`fullView`).
  if (params?.get("pane") === "askg" || params?.has("fullView")) installAskgFetches(params.has("fullView"), params.get("layoutReturn") === "1");
  if (params?.get("pane") === "risk") installRiskFetches();
  if (params?.get("pane") === "ek") installFilingEventFetches();
  if (params?.get("pane") === "jobs") installJobsFetches();
  const answer = (url: string): Response | null => {
    if (url.startsWith("https://api.github.com/repos/") && url.includes("/releases")) return Response.json(RELEASES);
    if (url.includes("/public/releases?")) return Response.json({ releases: RELEASES, complete: true, stale: false });
    if (url.endsWith("/public/releases/summaries")) return Response.json({ fetchedAt: new Date(0).toISOString(), stale: false, markdown: SUMMARIES });
    return null;
  };
  setHttpFetchTransport(async (url) => answer(url) ?? new Response("Not in the fixture", { status: 404 }));
  const pageFetch = window.fetch.bind(window);
  const fixtureFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return answer(url) ?? pageFetch(input, init);
  };
  window.fetch = Object.assign(fixtureFetch, { preconnect: pageFetch.preconnect }) as typeof fetch;
}

/** An invented company's calls, newest first; the newest is the one the Calls pane opens. */
const CALLS: CloudEarningsCallPayload[] = [2, 1, 4, 3].map((quarter, index) => ({
  id: `lumen-${index}`,
  ticker: "LUMN",
  companyName: "Lumen Instrument Works",
  fiscalYear: index < 2 ? 2026 : 2025,
  fiscalQuarter: quarter,
  callAt: new Date(Date.UTC(2026, 7 - index * 3, 6, 21)).toISOString(),
  status: "published",
  durationSeconds: 240 + index * 600,
  wordCount: 900,
  hasTranscript: true,
  sentiment: 0.18 - index * 0.07,
}));

const turn = (
  speaker: string,
  role: string | undefined,
  startSeconds: number,
  paragraphs: Array<[number, string]>,
  isQa = false,
): CloudTranscriptTurnPayload => ({
  speaker,
  role,
  company: role === "Analyst" ? "Harbour Street Research" : role ? "Lumen Instrument Works" : undefined,
  text: paragraphs.map(([, text]) => text).join(" "),
  paragraphs: paragraphs.map(([, text]) => text),
  paragraphStarts: paragraphs.map(([start]) => start),
  isQa,
  startSeconds,
});

/** Four minutes of an invented call, timed against the recording the page plays. */
const TURNS: CloudTranscriptTurnPayload[] = [
  turn("Operator", undefined, 4, [[4, "Good afternoon and welcome to the second quarter call of Lumen Instrument Works. All lines are in listen-only mode until the question and answer session."]]),
  turn("Mara Ellison", "Head of Investor Relations", 16, [[16, "Thank you, and good afternoon. With me are our chief executive and our chief financial officer. Our remarks include forward-looking statements, and the risks that could change them are in our annual report."]]),
  turn("Theo Brandt", "Chief Executive Officer", 31, [
    [31, "Thanks, Mara. The quarter came in ahead of the plan we set in February. Orders for the field spectrometers grew 14% from a year ago, and the backlog closed at $212 million, the highest in our history."],
    [52, "The new lens line in the river studio reached full output in June. It took two months longer than we wanted, but yields are now above 90% and the cost of each assembly is down by a fifth."],
    [74, "Turning to the classroom kits, schools placed their autumn orders earlier than usual. We shipped 38,000 kits in the quarter and expect a similar number in the third."],
  ]),
  turn("Ines Kovac", "Chief Financial Officer", 96, [
    [96, "Revenue was $148 million, up 11%. Gross margin was 46.2%, a point and a half better than last year, mostly from the lens yields Theo described."],
    [117, "Operating expenses rose 6% as we added service staff in two regions. Free cash flow was $19 million, and we ended the quarter with $96 million in cash and no debt."],
    [138, "For the full year we now expect revenue of $590 million to $605 million and a gross margin of about 46%."],
  ]),
  turn("Operator", undefined, 156, [[156, "We will now begin the question and answer session. The first question comes from Priya Nandakumar with Harbour Street Research."]], true),
  turn("Priya Nandakumar", "Analyst", 166, [[166, "Thanks for taking the question. How much of the margin gain is lasting, and how much came from the timing of the classroom shipments?"]], true),
  turn("Ines Kovac", "Chief Financial Officer", 178, [
    [178, "Most of it is lasting. The yield improvement stays with us. The classroom timing added perhaps thirty basis points that will reverse in the fourth quarter."],
    [196, "So the right way to think about the second half is a margin close to where we were this quarter, not above it."],
  ], true),
  turn("Priya Nandakumar", "Analyst", 208, [[208, "And on the backlog, how quickly does it convert?"]], true),
  turn("Theo Brandt", "Chief Executive Officer", 214, [[214, "About two thirds ships within two quarters. The rest is observatory work with acceptance testing, which runs on the customer's schedule."]], true),
  turn("Operator", undefined, 230, [[230, "That concludes today's call. Thank you for joining."]], true),
];

const CALL_TRANSCRIPT: CloudEarningsTranscriptPayload = {
  ...CALLS[0]!,
  timing: null,
  webcastUrl: "https://example.invalid/lumen/webcast",
  fullText: "",
  turns: TURNS,
  participants: [
    { name: "Theo Brandt", role: "Chief Executive Officer", company: "Lumen Instrument Works" },
    { name: "Ines Kovac", role: "Chief Financial Officer", company: "Lumen Instrument Works" },
    { name: "Priya Nandakumar", role: "Analyst", company: "Harbour Street Research" },
  ],
  summary: "Orders and margin came in ahead of plan. The lens line reached full output and the backlog is the largest the company has had.",
  guidance: "Full-year revenue of $590 million to $605 million and a gross margin of about 46%.",
  riskFactors: "Observatory work converts on customers' acceptance schedules.",
  notable: "Classroom kit orders arrived earlier than usual.",
  analystFocus: "How lasting the margin gain is, and how fast the backlog converts.",
  sentimentRationale: null,
  qaStartTurn: 4,
  asrModel: null,
  updatedAt: "2026-08-07T00:00:00Z",
};

/**
 * Every company's calls on three New York days, as production listed them on
 * Wednesday Oct 21, 2026, for `calls=calendar` and `calls=META`:
 * the day from today in New York, the start on New York's clock (null for a
 * call known by its day alone), ticker, company, fiscal year and quarter,
 * status, then length, words and tone for a transcribed one. Each start is
 * put on today's date when the page loads, so a picture shows the day's calls
 * gone and to come around the time it is taken.
 */
type DayCall = [day: number, clock: string | null, ticker: string, company: string, year: number | null, quarter: number | null,
  status: string, seconds: number | null, words: number | null, tone: number | null];
const DAY_CALLS: DayCall[] = [
  [0, "07:00", "TMO", "THERMO FISHER SCIENTIFIC INC.", 2026, 3, "published", 3433, 8409, 0.83],
  [0, "08:30", "CB", "Chubb Limited", 2026, 3, "published", 3440, 6860, 0.72],
  [0, "08:30", "CME", "CME Group", 2026, 3, "published", 900, 94, 0],
  [0, "08:30", "ELV", "Elevance Health", 2026, 3, "published", 3517, 9099, 0.68],
  [0, "08:30", "HCSG", "HEALTHCARE SERVICES GROUP INC", 2026, 3, "published", 2496, 6087, 0.72],
  [0, "08:30", "IART", "INTEGRA LIFESCIENCES HOLDINGS CORP", 2026, 3, "published", 900, 67, 0],
  [0, "08:30", "WAB", "Wabtec", 2026, 3, "published", 3300, 7950, 0.76],
  [0, "09:00", "ADC", "AGREE REALTY CORP", 2026, 3, "published", 2983, 7527, 0.65],
  [0, "09:00", "BKU", "BankUnited, Inc.", 2026, 3, "published", 3459, 8810, 0.68],
  [0, "09:00", "BWB", "Bridgewater Bancshares Inc", 2026, 3, "published", 2431, 6597, 0.78],
  [0, "09:00", "MCO", "Moody's Corporation", 2026, 3, "published", 3688, 9020, 0.7],
  [0, "09:00", "NEE", "NextEra Energy", 2026, 3, "published", 3654, 8672, 0.78],
  [0, "09:00", "ORRF", "ORRSTOWN FINANCIAL SERVICES INC", 2026, 4, "published", 2098, 4721, 0.74],
  [0, "09:00", "SSB", "SouthState Bank Corp", null, null, "capturing", null, null, null],
  [0, "10:30", "MHO", "M/I HOMES, INC.", 2026, 3, "published", 2015, 4962, -0.25],
  [0, "10:30", "UAL", "United Airlines Holdings", 2026, 3, "published", 3752, 10909, 0.55],
  [0, "10:44", "TDY", "Teledyne Technologies", null, 3, "published", 2956, 6201, 0.82],
  [0, "11:00", "AMX", "AMERICA MOVIL SAB DE CV/", 2026, 3, "published", 2699, 5631, 0.55],
  [0, "11:30", "ALK", "ALASKA AIR GROUP, INC.", 2026, 3, "published", 3181, 8576, -0.25],
  [0, "16:30", "CSX", "CSX Corporation", 2026, 3, "discovered", null, null, null],
  [0, "16:30", "KMI", "Kinder Morgan", 2026, 3, "discovered", null, null, null],
  [0, "16:30", "LVS", "Las Vegas Sands", 2026, 3, "discovered", null, null, null],
  [0, "16:30", "META", "Meta Platforms, Inc.", 2026, 3, "discovered", null, null, null],
  [0, "16:30", "TXN", "Texas Instruments", 2026, 3, "discovered", null, null, null],
  [0, "16:45", "CCI", "Crown Castle", 2026, 3, "discovered", null, null, null],
  [0, "17:00", "IBM", "IBM", 2026, 3, "discovered", null, null, null],
  [0, "17:00", "QS", "QuantumScape Corp", 2026, 3, "discovered", null, null, null],
  [0, "17:00", "SEIC", "SEI INVESTMENTS CO", null, null, "discovered", null, null, null],
  [0, "17:00", "WDFC", "WD 40 CO", 2026, 4, "discovered", null, null, null],
  [0, "17:30", "KNX", "Knight-Swift Transportation Holdings Inc.", 2026, 3, "discovered", null, null, null],
  [0, null, "DHR", "Danaher Corporation", 2026, 2, "discovered", null, null, null],
  [0, null, "NTRS", "Northern Trust", 2026, 3, "discovered", null, null, null],
  [0, null, "ONB", "OLD NATIONAL BANCORP /IN/", 2026, 3, "discovered", null, null, null],
  [0, null, "PM", "Philip Morris International", 2026, 3, "failed", null, null, null],
  [1, "08:00", "CURB", "Curbline Properties Corp.", 2026, 3, "discovered", null, null, null],
  [1, "08:00", "DOW", "Dow Inc.", 2026, 3, "discovered", null, null, null],
  [1, "08:00", "MOH", "MOLINA HEALTHCARE, INC.", 2026, 3, "discovered", null, null, null],
  [1, "08:00", "NDAQ", "Nasdaq, Inc.", 2026, 3, "discovered", null, null, null],
  [1, "08:00", "ROP", "Roper Technologies", 2026, 3, "discovered", null, null, null],
  [1, "08:00", "SPOT", "Spotify Technology S.A.", null, 3, "discovered", null, null, null],
  [1, "08:00", "THRM", "Gentherm Inc", 2026, 3, "discovered", null, null, null],
  [1, "08:30", "BFH", "BREAD FINANCIAL HOLDINGS, INC.", 2026, 3, "discovered", null, null, null],
  [1, "08:30", "CCZ", "COMCAST CORP", 2026, 3, "discovered", null, null, null],
  [1, "08:30", "DGX", "Quest Diagnostics", 2026, 3, "discovered", null, null, null],
  [1, "08:30", "HON", "Honeywell Technologies", 2026, 3, "discovered", null, null, null],
  [1, "08:30", "LMT", "Lockheed Martin", 2026, 3, "discovered", null, null, null],
  [1, "08:30", "PG", "PROCTER & GAMBLE Co", 2027, 1, "discovered", null, null, null],
  [1, "08:30", "PHM", "PulteGroup", 2026, 3, "discovered", null, null, null],
  [1, "08:30", "STC", "STEWART INFORMATION SERVICES CORP", 2026, 3, "discovered", null, null, null],
  [1, "08:30", "URI", "United Rentals", 2026, 3, "discovered", null, null, null],
  [1, "08:30", "WCN", "Waste Connections, Inc.", 2026, 3, "discovered", null, null, null],
  [1, "08:30", "WH", "WYNDHAM HOTELS & RESORTS, INC.", 2026, 3, "discovered", null, null, null],
  [1, "09:00", "BX", "Blackstone Inc.", 2026, 3, "discovered", null, null, null],
  [1, "09:00", "FRMEP", "FIRST MERCHANTS CORP", 2026, 3, "discovered", null, null, null],
  [1, "09:00", "LOB", "Live Oak Bancshares, Inc.", 2026, 3, "discovered", null, null, null],
  [1, "09:00", "MEDP", "Medpace Holdings, Inc.", 2026, 3, "discovered", null, null, null],
  [2, "08:00", "BAH", "Booz Allen Hamilton Holding Corp", 2027, 2, "discovered", null, null, null],
  [2, "08:00", "RITM", "Rithm Capital Corp.", 2026, 3, "discovered", null, null, null],
  [2, "08:30", "AXP", "AMERICAN EXPRESS CO", 2026, 3, "discovered", null, null, null],
  [2, "09:00", "EBC", "Eastern Bankshares, Inc.", 2026, 3, "discovered", null, null, null],
  [2, "09:00", "FCNCA", "FIRST CITIZENS BANCSHARES INC /DE/", 2026, 3, "discovered", null, null, null],
  [2, "09:00", "HTH", "Hilltop Holdings Inc.", null, 3, "discovered", null, null, null],
  [2, "09:00", "PINE", "Alpine Income Property Trust, Inc.", 2026, 3, "discovered", null, null, null],
  [2, "09:30", "FIBK", "FIRST INTERSTATE BANCSYSTEM INC", 2026, 3, "discovered", null, null, null],
  [2, "09:30", "GNTX", "GENTEX CORP", 2026, 3, "discovered", null, null, null],
  [2, "10:00", "EAF", "GRAFTECH INTERNATIONAL LTD", 2026, 3, "discovered", null, null, null],
  [2, "10:00", "ORC", "Orchid Island Capital, Inc.", 2026, 3, "discovered", null, null, null],
  [2, "11:00", "FIX", "Comfort Systems USA", 2026, 3, "discovered", null, null, null],
];

/** META's calls before today's, newest first, as production lists them. */
const META_PAST: Array<[callAt: string, year: number | null, quarter: number, seconds: number | null, words: number, tone: number]> = [
  ["2026-07-29T20:30:00Z", null, 2, 3792, 10431, 0.82],
  ["2026-04-29T21:30:00Z", 2026, 1, null, 9991, 0.82],
  ["2026-01-28T21:30:00Z", 2025, 4, null, 9830, 0.82],
  ["2025-10-29T20:30:00Z", 2025, 3, null, 9480, 0.82],
  ["2025-07-30T21:00:00Z", 2025, 2, null, 9424, 0.82],
  ["2025-04-30T21:00:00Z", 2025, 1, null, 9164, 0.72],
  ["2025-01-29T22:00:00Z", 2024, 4, null, 9346, 0.85],
  ["2024-10-30T21:00:00Z", 2024, 3, null, 8935, 0.78],
];

const NEW_YORK_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
const NEW_YORK_CLOCK = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function shiftDay(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** The instant of `clock` on New York's `date`, or its day alone at 00:00 UTC. */
function newYorkInstant(date: string, clock: string | null): string {
  if (!clock) return `${date}T00:00:00.000Z`;
  const [hour, minute] = clock.split(":").map(Number) as [number, number];
  // New York is four or five hours behind UTC; take the guess its clock reads back.
  for (const offset of [4, 5]) {
    const at = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), hour + offset, minute));
    if (NEW_YORK_CLOCK.format(at) === clock && NEW_YORK_DAY.format(at) === date) return at.toISOString();
  }
  return `${date}T${clock}:00.000Z`;
}

function dayCalls(): Array<CloudEarningsCallPayload & { day: string }> {
  const today = NEW_YORK_DAY.format(new Date());
  return DAY_CALLS.map(([day, clock, ticker, companyName, fiscalYear, fiscalQuarter, status, seconds, words, tone]) => {
    const date = shiftDay(today, day);
    const published = status === "published";
    return {
      id: `${ticker}-${date}`, ticker, companyName, fiscalYear, fiscalQuarter, callAt: newYorkInstant(date, clock), status,
      durationSeconds: seconds, wordCount: words, hasTranscript: published, sentiment: published ? tone : null,
      webcastUrl: `https://example.invalid/${ticker.toLowerCase()}/webcast`, callTimeKnown: clock !== null, day: date,
    };
  });
}

/** What the calls list answers: the days asked for, a company's calls, or the shelf of transcripts. */
function callList(search: URLSearchParams): CloudEarningsCallPayload[] {
  const calls = dayCalls();
  const strip = ({ day: _day, ...call }: CloudEarningsCallPayload & { day: string }) => call;
  if (search.get("upcoming") === "true") {
    const from = search.get("from") ?? "";
    const to = search.get("to") ?? "9999-12-31";
    return calls.filter((call) => call.day >= from && call.day <= to).map(strip);
  }
  const ticker = search.get("ticker")?.toUpperCase();
  if (ticker) {
    const past = ticker === "META" ? META_PAST.map(([callAt, fiscalYear, fiscalQuarter, durationSeconds, wordCount, sentiment], index) => ({
      id: `META-past-${index}`, ticker: "META", companyName: "Meta Platforms, Inc.", fiscalYear, fiscalQuarter, callAt, status: "published",
      durationSeconds, wordCount, hasTranscript: true, sentiment, webcastUrl: "https://example.invalid/meta/webcast",
    })) : [];
    return [...calls.filter((call) => call.ticker === ticker).map(strip), ...past];
  }
  // The shelf: transcribed calls, newest first.
  return calls.filter((call) => call.hasTranscript).map(strip).reverse();
}

/**
 * Gloom Cloud for the Calls pane: signed in on Pro, the invented shelf and
 * transcript, and the recording at `audio` (a call without one with `none`).
 * With `calls`, the production-like day of calls above instead.
 */
function installCallFetches(params: URLSearchParams): void {
  const audio = params.get("audio") ?? "none";
  const production = params.has("calls");
  apiClient.setSessionToken("fixture-session");
  apiClient.restoreCachedUser({
    id: "fixture-user", name: "Fixture", email: "fixture@example.invalid", emailVerified: true, plan: "pro", effectivePlan: "pro",
  } as never);
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/audio")) {
      return audio === "none"
        ? Response.json({ message: "No recording for this call." }, { status: 404 })
        : Response.json({ kind: "recording", url: audio, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), durationSeconds: 240 });
    }
    if (path.includes("/transcripts/")) return Response.json(CALL_TRANSCRIPT);
    if (path.endsWith("/transcripts")) return Response.json({ calls: production ? callList(new URL(String(url)).searchParams) : CALLS });
    return Response.json({ message: "Not in the fixture" }, { status: 404 });
  });
}

/** Signed in on Pro, as the Gloom Cloud panes below need, with `answer` for every Cloud read. */
function signInOnPro(answer: (path: string, url: URL) => Response): void {
  apiClient.setSessionToken("fixture-session");
  apiClient.restoreCachedUser({
    id: "fixture-user", name: "Fixture", email: "fixture@example.invalid", emailVerified: true, plan: "pro", effectivePlan: "pro",
  } as never);
  setCloudApiFetchTransport(async (url) => {
    const parsed = new URL(String(url));
    return answer(parsed.pathname, parsed);
  });
}

const FIXTURE_AT = "2026-08-07T14:00:00.000Z";
const ASKG_QUESTION = "How did Lumen Instrument Works' margins move over the last four quarters, and what drove the change?";
/**
 * An invented answer in the shapes Ask Gloom writes: a heading, paragraphs, a
 * table, a list, citations, and the blocks it places where they belong (a
 * strip of figures, bars by quarter, a line through the quarters, a table).
 */
const ASKG_ANSWER = [
  "## Margins over the last four quarters",
  "",
  "[[kpi:kpi_1,kpi_2,kpi_3]]",
  "",
  "Gross margin rose from 44.1% to 46.2% over the year [1], mostly from better yields on the new lens line in the river studio. Operating margin moved less, because the company added service staff in two regions and paid for moving its classroom kit assembly [2].",
  "",
  "| Quarter | Revenue | Gross margin | Operating margin |",
  "|---|---:|---:|---:|",
  "| Q3 2025 | $131.0M | 44.1% | 12.4% |",
  "| Q4 2025 | $139.5M | 44.8% | 12.9% |",
  "| Q1 2026 | $142.2M | 45.3% | 13.1% |",
  "| Q2 2026 | $148.0M | 46.2% | 13.6% |",
  "",
  "[[chart:chart_1]]",
  "[[chart:chart_2]]",
  "",
  "What moved it:",
  "",
  "- Lens yields above 90% cut the cost of each assembly by about a fifth [2].",
  "- Classroom kit orders arrived earlier than usual, which added perhaps thirty basis points that will reverse in the fourth quarter.",
  "- Hiring service staff raised operating expenses 6% from a year ago.",
  "",
  "By segment, revenue grew fastest in the field spectrometers [1]:",
  "",
  "| Segment | Q3 2025 | Q4 2025 | Q1 2026 | Q2 2026 | Change over the year |",
  "|---|---:|---:|---:|---:|---:|",
  "| Field spectrometers | $61.2M | $64.0M | $66.9M | $70.1M | +14.5% |",
  "| Classroom kits | $38.4M | $41.2M | $40.3M | $42.0M | +9.4% |",
  "| Observatory work | $31.4M | $34.3M | $35.0M | $35.9M | +14.3% |",
  "",
  "The company expects a gross margin of about 46% for the full year [2], so the second half should look like this quarter rather than better.",
  "",
  "[[table:table_1]]",
].join("\n");

const ASKG_QUARTERS = ["Q3 2025", "Q4 2025", "Q1 2026", "Q2 2026"];
const askgPoints = (values: number[]) => values.map((y, index) => ({ x: ASKG_QUARTERS[index]!, y }));
/** The blocks the invented answer places, as a transcript keeps them on the reads that produced them. */
const ASKG_READ_BLOCKS = {
  kpis: [
    { id: "kpi_1", label: "Revenue, Q2 2026", value: "$148.0M", delta: "+13.0% on the year", tone: "pos" },
    { id: "kpi_2", label: "Gross margin", value: "46.2%", delta: "+2.1 pts", tone: "pos" },
    { id: "kpi_3", label: "Operating margin", value: "13.6%", delta: "+1.2 pts", tone: "neutral" },
  ],
};
const ASKG_DRAWN_BLOCKS = {
  charts: [
    { id: "chart_1", title: "Revenue by quarter", unit: "$M", chartType: "bar", series: [{ label: "Revenue", points: askgPoints([131.0, 139.5, 142.2, 148.0]) }] },
    {
      id: "chart_2", title: "Margins by quarter", unit: "%", chartType: "multi_line",
      series: [{ label: "Gross margin", points: askgPoints([44.1, 44.8, 45.3, 46.2]) }, { label: "Operating margin", points: askgPoints([12.4, 12.9, 13.1, 13.6]) }],
    },
  ],
  tables: [{
    id: "table_1",
    title: "Service staff by region",
    columns: [{ key: "region", label: "Region" }, { key: "staff", label: "Staff", align: "right" }, { key: "added", label: "Added this year", align: "right" }],
    rows: [{ region: "River valley", staff: 212, added: 31 }, { region: "North coast", staff: 148, added: 22 }, { region: "Highlands", staff: 96, added: 0 }],
  }],
};

/** Two functions a cited read opens, so the answer's citations are chips that open them. */
function askgSourceRegistry(): PluginRegistry {
  const pane = (id: string, name: string, icon: string) => [id, { id, name, icon, component: () => null, defaultPosition: "right" }] as const;
  const template = (id: string, paneId: string, label: string, prefix: string) => [id, { id, paneId, label, description: label, shortcut: { prefix, argKind: "ticker" } }] as const;
  return {
    panes: new Map([pane("financials", "Financials", "F"), pane("ticker-detail", "Ticker", "T")]),
    paneTemplates: new Map([template("financials-pane", "financials", "Financials", "FA"), template("ticker-detail-pane", "ticker-detail", "Ticker", "T")]),
    // The status bar under Ask's full view asks for its widgets.
    renderSlot: () => null,
  } as unknown as PluginRegistry;
}

/**
 * Gloom Cloud for Ask Gloom: signed in on Pro, with one invented conversation
 * the pane reopens as the one it last showed, its answer citing two reads.
 * `earlier` lists more of them from the days before, as a full view's rail shows them.
 */
function installAskgFetches(earlier = false, followUp = false): void {
  const at = earlier ? new Date(Date.now() - 3_600_000).toISOString() : FIXTURE_AT;
  const summary = { id: "conv-fixture", title: "Lumen margins", messageCount: followUp ? 4 : 2, lastMessageAt: at, createdAt: at, updatedAt: at };
  const before = (hours: number, title: string) => {
    const then = new Date(Date.now() - hours * 3_600_000).toISOString();
    return { id: `conv-${hours}`, title, messageCount: 2, lastMessageAt: then, createdAt: then, updatedAt: then };
  };
  const items = earlier ? [
    summary,
    before(30, "Holdings reporting this week"),
    before(34, "Classroom kit orders by season"),
    before(80, "Observatory backlog against last year"),
    before(130, "Which suppliers make the rare-earth glass the lenses need?"),
    before(500, "River studio output since June"),
  ] : [summary];
  const tool = (ref: number, name: string, args: Record<string, string>) => ({ toolCallId: `call-${ref}`, name, origin: "server", status: "ok", args, rowCount: 8, ref });
  signInOnPro((path) => {
    if (path.endsWith("/askg/conversations")) return Response.json({ count: items.length, items });
    if (path.endsWith("/askg/conversations/conv-fixture")) {
      return Response.json({
        ...summary,
        capabilities: { feedback: 1 },
        messages: [
          { seq: 1, role: "user", text: ASKG_QUESTION, tools: [], turnId: "turn-fixture", createdAt: FIXTURE_AT },
          {
            seq: 2, role: "assistant", text: ASKG_ANSWER, turnId: "turn-fixture", createdAt: FIXTURE_AT, feedback: null,
            tools: [
              { ...tool(1, "company.financials", { symbol: "LUMN" }), blocks: ASKG_READ_BLOCKS },
              tool(2, "company.profile", { symbol: "LUMN" }),
              { toolCallId: "call-script", name: "run_script", origin: "server", status: "ok", rowCount: 2, blocks: ASKG_DRAWN_BLOCKS },
            ],
          },
          ...(followUp ? [
            { seq: 3, role: "user", text: "Which quarter was strongest?", tools: [], turnId: "follow-up", createdAt: FIXTURE_AT },
            { seq: 4, role: "assistant", text: "Q2 2026.", tools: [], turnId: "follow-up", createdAt: FIXTURE_AT },
          ] : []),
        ],
      });
    }
    return Response.json({});
  });
  askgConversationListStore.rememberOpen("conv-fixture");
  setSharedRegistryForTests(askgSourceRegistry());
}

const RISK_COMPANY = { ticker: "LUMN", cik: "0000000009", name: "Lumen Instrument Works", shortName: "Lumen" };
const RISK_HEADINGS: Array<[group: string, heading: string]> = [
  ["Operations", "We rely on a single studio on the river for the lenses in every field spectrometer, and a flood, fire or long outage there would stop most of our shipments for months."],
  ["Operations", "Yields on the new lens line could fall back below the levels we reached this year, which would raise the cost of each assembly and lower our gross margin."],
  ["Customers", "Observatory customers accept our instruments on their own testing schedules, so revenue from our backlog can arrive later than we expect and vary widely from quarter to quarter."],
  ["Customers", "School districts buy classroom kits from annual budgets that depend on public funding, and a cut to those budgets would reduce our orders in the autumn season."],
  ["Supply", "A few suppliers make the rare-earth glass our lenses need, and a shortage, a tariff or an export rule could raise its price or delay our production."],
  ["People", "We depend on a small number of optical engineers whose knowledge of our grinding process is hard to replace, and losing them could slow new products."],
  ["Technology", "Competitors may bring cheaper sensors to market that make our spectrometers less attractive to field researchers who are sensitive to price."],
  ["Financial", "Our results depend on a few large observatory contracts each year, and the loss or delay of one of them would affect our revenue for the whole year."],
];

function riskReport(year: number) {
  const latest = year === 2026;
  return {
    id: `lumen-risk-${year}`, ticker: "LUMN", company: RISK_COMPANY, reportYear: year,
    filedAt: `${year}-02-26T21:05:00Z`, filingDate: `${year}-02-26`, updatedAt: `${year}-02-27T09:00:00Z`,
    riskCount: RISK_HEADINGS.length, groupCount: 6, wordCount: 9200, addedCount: latest ? 1 : null, removedCount: latest ? 1 : null, rewordedCount: latest ? 1 : null,
    overview: [
      "Risk now centres on the single lens studio: the company names a flood or long outage there first, ahead of every customer risk.",
      "A new risk on rare-earth glass suppliers reflects the tariff and export rules that came in during the year, which the prior filing did not mention.",
      "The observatory backlog is described as converting on customers' testing schedules, a softer promise than last year's two-quarter estimate.",
    ].join("\n"),
    docUrl: `https://example.invalid/lumen/10-k-${year}`,
    groups: ["Operations", "Customers", "Supply", "People", "Technology", "Financial"],
    risks: RISK_HEADINGS.map(([group, heading]) => ({ heading, group, excerpt: heading, words: 900 })),
    diff: latest ? {
      added: [4],
      removed: [{ heading: "We may not complete the move of classroom kit assembly to the new building on time, which would delay autumn shipments to schools.", group: "Operations", excerpt: "" }],
      reworded: [{ index: 2, similarity: 0.58, headingChanged: true, priorHeading: "Most of our backlog ships within two quarters." }],
      matched: 7, priorRiskCount: 8,
    } : null,
    notes: {
      added: [{ index: 4, text: "First named this year: the filing ties the risk to new export rules on rare-earth glass and names two suppliers by region, not by name." }],
      removed: [{ index: 0, text: "The move finished in the spring, so the filing no longer lists it as a risk to autumn shipments." }],
      reworded: [{ index: 2, text: "The two-quarter estimate is gone; revenue from the backlog now arrives on the customer's own testing schedule, with no estimate given." }],
      top: [],
    },
    otherYears: [],
  };
}

/** Gloom Cloud for RISK: two years of an invented company's 10-K risk factors, the newest compared with the one before. */
function installRiskFetches(): void {
  signInOnPro((path) => {
    const year = /\/cloud\/risks\/[^/]+\/(\d{4})$/.exec(path)?.[1];
    if (year) return Response.json(riskReport(Number(year)));
    if (path.includes("/cloud/risks/")) {
      return Response.json({ company: RISK_COMPANY, reports: [2026, 2025].map((entry) => { const { docUrl: _d, groups: _g, risks: _r, diff: _f, notes: _n, otherYears: _o, ...summary } = riskReport(entry); return summary; }) });
    }
    return Response.json({ message: "Not in the fixture" }, { status: 404 });
  });
}

/** Gloom Cloud for EK: an invented company's 8-Ks, four read and two listed under them. */
function installFilingEventFetches(): void {
  const event = (index: number, date: string, labels: string[], read: { headline: string; summary: string[]; people?: Array<{ name: string; role: string; action: string; effective: string | null }> } | null) => ({
    id: `lumen-8k-${index}`, ticker: "LUMN", company: RISK_COMPANY, filedAt: `${date}T20:30:00Z`, filingDate: date, form: "8-K",
    docUrl: `https://example.invalid/lumen/8-k-${index}`, items: labels.map((_, item) => `${item + 1}.01`), labels, kinds: [], material: index < 2,
    headline: read?.headline ?? null, summary: read ? read.summary.join("\n") : null, people: read?.people ?? [], read: read !== null,
  });
  const events = [
    event(0, "2026-10-14", ["Executive change", "Exhibits"], {
      headline: "Chief financial officer Ines Kovac to step down at the end of the year; the controller takes over while the board searches.",
      summary: [
        "Ines Kovac leaves on December 31 after six years in the role and stays as an adviser until the end of March to hand over the annual audit.",
        "The board named the controller, Arjun Mehta, interim chief financial officer and said it will consider candidates from inside and outside the company.",
      ],
      people: [
        { name: "Ines Kovac", role: "Chief Financial Officer", action: "resigned", effective: "2026-12-31" },
        { name: "Arjun Mehta", role: "Interim Chief Financial Officer", action: "appointed", effective: "2027-01-01" },
      ],
    }),
    event(1, "2026-09-02", ["Material agreement", "Exhibits"], {
      headline: "A five-year supply agreement for rare-earth glass with a second supplier, at prices fixed for the first two years.",
      summary: [
        "The agreement covers about 40% of the glass the lens studio expects to use and lets the company buy more at the same price if orders grow.",
        "Either side can end it after three years with twelve months' notice; the company pays a fee if it buys less than the agreed minimum in any year.",
      ],
    }),
    event(2, "2026-08-06", ["Results of operations", "Exhibits"], {
      headline: "Second quarter revenue of $148 million, up 11%, and a full-year outlook raised to $590 million to $605 million.",
      summary: [
        "Gross margin was 46.2%, a point and a half better than a year ago, from higher yields on the new lens line.",
        "Free cash flow was $19 million, and the company ended the quarter with $96 million in cash and no debt.",
      ],
    }),
    event(3, "2026-06-18", ["Shareholder vote"], {
      headline: "Shareholders elected all seven directors and approved the auditor at the annual meeting.",
      summary: ["The advisory vote on executive pay passed with 91% of the votes cast."],
    }),
    event(4, "2026-05-07", ["Results of operations", "Regulation FD disclosure", "Exhibits"], null),
    event(5, "2026-03-12", ["Other events"], null),
  ];
  signInOnPro((path) => (path.includes("/cloud/events/")
    ? Response.json({ ticker: "LUMN", events })
    : Response.json({ message: "Not in the fixture" }, { status: 404 })));
}

/** Hiring's coverage table holds one invented company, whose summary fills every section past a short pane. */
const JOBS_SUMMARY = createTestJobsSummary();

function installJobsFetches(): void {
  signInOnPro((path) => {
    if (path.endsWith("/cloud/jobs")) {
      const { ticker, companyName, openCount, coverage, change30d, posted30d, new7d } = JOBS_SUMMARY;
      return Response.json({
        asOf: FIXTURE_AT, covered: 1, total: 1,
        movers: [{ ticker, companyName, openCount, employeeCount: coverage.employeeCount, change30d, posted30d, new7d, topFunction: "Engineering", topCountry: { code: "US", share: 0.32 } }],
      });
    }
    if (path.endsWith("/postings")) return Response.json({ postings: [], total: JOBS_SUMMARY.recent.length });
    if (path.includes("/cloud/jobs/")) return Response.json(JOBS_SUMMARY);
    return Response.json({ message: "Not in the fixture" }, { status: 404 });
  });
}

const RUNTIME = createTestPluginRuntime();

function JobsFixturePane(props: PaneProps) {
  return (
    <PluginRenderProvider pluginId="jobs" runtime={RUNTIME}>
      <JobsPane {...props} />
    </PluginRenderProvider>
  );
}

function CallsFixturePane(props: PaneProps) {
  return (
    <PluginRenderProvider pluginId="research" runtime={RUNTIME}>
      <EarningsCallsPane {...props} />
    </PluginRenderProvider>
  );
}

function AskgFixturePane(props: PaneProps) {
  const dispatch = useAppDispatch();
  const stateRef = useAppStateRef();
  // A setting the pane saves (what Gloom knows about the person) lands in the app's config, where the app's own runtime puts it.
  const runtime = useMemo(() => ({
    ...RUNTIME,
    setConfigState: async (pluginId: string, key: string, value: unknown) => {
      const config = stateRef.current.config;
      dispatch({ type: "SET_CONFIG", config: { ...config, pluginConfig: { ...config.pluginConfig, [pluginId]: { ...config.pluginConfig[pluginId], [key]: value } } } });
    },
  }), [dispatch, stateRef]);
  return (
    <PluginRenderProvider pluginId="gloomberb-cloud" runtime={runtime}>
      <ASKGPane {...props} />
    </PluginRenderProvider>
  );
}

function RiskFixturePane(props: PaneProps) {
  return (
    <PluginRenderProvider pluginId="ticker-research" runtime={RUNTIME}>
      <RiskFactorsPane {...props} />
    </PluginRenderProvider>
  );
}

function FilingEventsFixturePane(props: PaneProps) {
  return (
    <PluginRenderProvider pluginId="ticker-research" runtime={RUNTIME}>
      <FilingEventsPane {...props} />
    </PluginRenderProvider>
  );
}

const ChangelogPane = changelogModule.panes![0]!.component;

function ChangelogFixturePane(props: PaneProps) {
  return (
    <PluginRenderProvider pluginId="changelog" runtime={RUNTIME}>
      <ChangelogPane {...props} />
    </PluginRenderProvider>
  );
}

/** A document as Search opens one: sections under their headings, key facts above them, the match marked in one. */
const ARTICLE = parseArticle([
  { heading: "Results", text: Array.from({ length: 4 }, (_, index) => SENTENCES.slice(index % 3).join(" ")).join("\n\n") },
  { heading: "Outlook", text: Array.from({ length: 4 }, (_, index) => SENTENCES.slice((index + 1) % 3).join(" ")).join("\n\n") },
]);
const FACTS = ["Enrolment of 240 participants at four sites", "Results expected 12 months after the last visit", "Distance walked up 18% at twelve weeks"];

function ReaderFixturePane({ focused, width, height }: PaneProps) {
  return (
    <ArticleReader
      articleKey="invented"
      title="An invented story about a workshop that builds instruments"
      meta={["Workshop News", "Oct 12, 2026"]}
      lead={SENTENCES.slice(0, 2).join(" ")}
      facts={FACTS}
      body={ARTICLE}
      highlight={{ section: 1, terms: ["outcome"] }}
      focused={focused}
      width={width}
      height={height}
    />
  );
}

function MarkdownFixturePane({ width }: PaneProps) {
  const scrollRef = useRef<ScrollBoxRenderable>(null);
  return (
    <DetailScrollBody ref={scrollRef}>
      <MarkdownText text={RELEASE_BODY} lineWidth={Math.max(12, width - 2)} />
    </DetailScrollBody>
  );
}

function ProseFixturePane({ width }: PaneProps) {
  const scrollRef = useRef<ScrollBoxRenderable>(null);
  return (
    <DetailScrollBody ref={scrollRef}>
      <Box flexDirection="column" gap={1}>
        {Array.from({ length: 4 }, (_, index) => <Prose key={index} text={[...SENTENCES, ...SENTENCES].slice(index).join(" ")} width={Math.max(12, width - 2)} />)}
        <BulletList items={SENTENCES} width={Math.max(12, width - 2)} />
      </Box>
    </DetailScrollBody>
  );
}

type InlineRow = SectionedRow<{ id: string; key: string; does: string }>;
const INLINE_ROWS: InlineRow[] = buildSectionedRows([
  { label: "Start here", items: SENTENCES.slice(0, 4).map((does, index) => ({ id: `s${index}`, key: `K${index}`, does })) },
  { label: "More keys", items: SENTENCES.slice(2).map((does, index) => ({ id: `m${index}`, key: `M${index}`, does })) },
], (item) => item.id);
const INLINE_COLUMNS = [
  { id: "key", label: "KEY", width: 8, align: "left" as const },
  { id: "does", label: "DOES", width: 20, align: "left" as const, flexGrow: 1 },
];
/** Words that run a few characters past a count of cells, and fit the pixels those cells take. */
const valueFor = (columns: number, index: number) => `${SENTENCES[index % SENTENCES.length]} ${SENTENCES[(index + 1) % SENTENCES.length]}`.slice(0, Math.max(4, columns + 3)).trimEnd();

/**
 * A page that sets things inline, as Help, the account plans and executive
 * pay do: prose, a table as tall as its rows, label and value rows, prose.
 */
function InlineFixturePane({ width }: PaneProps) {
  const scrollRef = useRef<ScrollBoxRenderable>(null);
  const { nativePaneChrome } = useUiCapabilities();
  const inner = Math.max(12, width - 2);
  const tableHeight = sectionedRowsHeight(INLINE_ROWS);
  return (
    <DetailScrollBody ref={scrollRef}>
      <Box flexDirection="column" gap={1}>
        <Prose text={SENTENCES.slice(0, 2).join(" ")} width={inner} />
        <Box flexDirection="column" height={nativePaneChrome ? undefined : tableHeight}>
          <DataTableView<InlineRow>
            columns={INLINE_COLUMNS}
            items={INLINE_ROWS}
            selection={{ kind: "none" }}
            rootWidth={inner}
            rootHeight={tableHeight}
            horizontalPadding={0}
            virtualize={false}
            fitRows
            sortColumnId={null}
            sortDirection="asc"
            getItemKey={(row) => row.key}
            renderSectionHeader={renderSectionedRowHeader}
            renderCell={(row, column) => (isSectionedItemRow(row) ? { text: column.id === "key" ? row.item.key : row.item.does } : { text: "" })}
            emptyStateTitle="Nothing"
          />
        </Box>
        <Box flexDirection="column">
          {Array.from({ length: 5 }, (_, index) => (
            <KeyValueRow key={index} label={`Field ${index + 1}`} value={valueFor(inner - 12, index)} width={inner} labelWidth={12} />
          ))}
          {/* Two metrics side by side, as the options and bond calculators pair them. */}
          <Box flexDirection="row">
            <KeyValueRow label="Model" value="3.0211" detail="per unit" width={Math.floor(inner / 2)} />
            <KeyValueRow label="Implied IV" value="24.10%" detail="from mid" width={inner - Math.floor(inner / 2)} />
          </Box>
        </Box>
        <Prose text={SENTENCES.slice(3).join(" ")} width={inner} />
      </Box>
    </DetailScrollBody>
  );
}

interface ListRow { id: string; name: string; value: string }
const LIST_ROWS: ListRow[] = Array.from({ length: 24 }, (_, index) => ({
  id: `r${index}`,
  name: `Invented series ${index + 1}`,
  value: (100 + index * 3.7).toFixed(1),
}));
const LIST_RANGE = { value: "1y", options: [{ value: "1y", label: "1Y" }, { value: "5y", label: "5Y" }], onChange: () => {} };
const listMatches = (row: ListRow, query: string) => row.name.toLowerCase().includes(query);
const listColumns = (width: number) => [
  { id: "name", label: "SERIES", width: Math.max(8, width - 12), align: "left" as const },
  { id: "value", label: "LAST", width: 8, align: "right" as const },
];

/**
 * A series list beside its detail under a query bar, as the economic
 * statistics, GPU history and market valuation panes lay it out: the bar is
 * taller than a row on the desktop, and the list and detail end at the footer.
 */
function ListDetailFixturePane({ focused, width, height }: PaneProps) {
  const [selectedId, setSelectedId] = useState("r0");
  const list = useSeriesList({ focused, items: LIST_ROWS, getId: (row) => row.id, matchesQuery: listMatches, selectedId, onSelect: setSelectedId, reload: () => {}, range: LIST_RANGE });
  return (
    <SeriesListDetail
      list={list}
      width={width}
      height={height}
      focused={focused}
      listWidth={40}
      searchPlaceholder="filter series"
      columns={listColumns}
      rows={list.visible}
      getRowId={(row) => row.id}
      renderCell={(row, column) => ({ text: column.id === "name" ? row.name : row.value })}
      emptyStateTitle="No series"
      renderDetail={(size) => (
        <Box flexDirection="column" paddingX={1}>
          <Prose text={[...SENTENCES, ...SENTENCES, ...SENTENCES].join(" ")} width={Math.max(12, size.width - 2)} />
        </Box>
      )}
    />
  );
}

export const LAYOUT_PANES = {
  inline: { name: "Inline", component: InlineFixturePane },
  list: { name: "List and detail", component: ListDetailFixturePane },
  changelog: { name: "Changelog", component: ChangelogFixturePane },
  calls: { name: "Earnings Calls", component: CallsFixturePane },
  askg: { name: "Ask Gloom", component: AskgFixturePane },
  risk: { name: "Risk Factors", component: RiskFixturePane },
  ek: { name: "8-K Events", component: FilingEventsFixturePane },
  jobs: { name: "Hiring", component: JobsFixturePane },
  reader: { name: "Reader", component: ReaderFixturePane },
  markdown: { name: "Markdown", component: MarkdownFixturePane },
  prose: { name: "Prose", component: ProseFixturePane },
};

/** One pane, docked alone or floating over an empty dock at a size off the cell grid. */
export function layoutLayout(params: URLSearchParams): LayoutConfig {
  const paneId = params.get("pane") ?? "changelog";
  const instanceId = `${paneId}:layout`;
  // The Calls pane opens on the newest call's transcript, as a layout can ask it to;
  // `calls=calendar` opens it alone, and `calls=<ticker>` on that company's calls.
  const production = paneId === "calls" ? params.get("calls") : null;
  // Unbound, CALLS opens on the calendar; the shelf of transcripts is where a `quarter` setting opens its call.
  const settings = paneId === "calls" && !production ? { view: "transcripts", quarter: "latest", reader: params.get("reader") ?? "transcript" } : undefined;
  // RISK and EK read the invented company's filings.
  const fixed = production && production !== "calendar" ? production : paneId === "risk" || paneId === "ek" ? "LUMN" : null;
  const binding = fixed ? { kind: "fixed" as const, symbol: fixed } : { kind: "none" as const };
  const instance = { instanceId, paneId, binding, ...(settings ? { settings } : {}) };
  if (params.get("mode") !== "float") return { dockRoot: { kind: "pane", instanceId }, instances: [instance], floating: [], detached: [] };
  const columns = window.innerWidth / WEB_CELL_WIDTH;
  const rows = window.innerHeight / WEB_CELL_HEIGHT;
  return {
    dockRoot: null,
    instances: [instance],
    floating: [{ instanceId, x: 2.5, y: 2.25, width: Math.round(columns * 78) / 100 + 0.37, height: Math.round(rows * 78) / 100 + 0.41, zIndex: 50 }],
    detached: [],
  } as LayoutConfig;
}
