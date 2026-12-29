import { useCallback, useMemo, useState } from "react";
import type {
  CloudRiskNotePayload,
} from "../../../../api-client";
import {
  BulletList, EmptyState, PaneStatusBody, Prose, QueryBar, READING_WIDTH, SectionHeading, Spinner, StatGrid,
  usePaneFooter,
  type PaneFooterSegment,
  type PaneHint,
} from "../../../../components";
import { savedCopyFooterInfo } from "../../../../components/layout/pane/footer";
import { ReaderMeasure } from "../../../../components/reader/reader-text";
import { useAsyncResource } from "../../../../react/async-resource";
import { colors } from "../../../../theme/colors";
import {
  Box,
  ScrollBox,
  Text,
  useUiCapabilities,
} from "../../../../ui";
import { isPermanentClientError } from "../../../../api-client/errors";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { formatFilingDate, formatShortDate } from "../../../../utils/datetime-format";
import { usePluginPaneState } from "../../../runtime";
import { useFilingYearReader } from "../../shared/filing-year-reader";
import { useOpenFilingLink } from "../../shared/open-filing";
import { useProFeatureWall, type ProFeatureWallCopy, type ReadGuard } from "../../../cloud-ui";
import { useBoundTicker, useIssuerListing } from "../../shared/ticker-request";
import { getSavedRiskReport, getSavedRiskReports, loadRiskReport, loadRiskReports, noRiskFactorsTitle } from "./data";
import { RISK_LOCK } from "./lock-note";
import { tf } from "../../../../i18n";

export const RISK_FACTORS_PANE_ID = "risk-factors";

function noteFor(
  notes: CloudRiskNotePayload[],
  index: number,
): string | undefined {
  return notes.find((note) => note.index === index)?.text;
}

/** A risk's tag keeps its room in the line above it; its group wraps after it. */
const NATIVE_KEEP = { flexShrink: 0 } as const;
const NATIVE_WRAP = { wrapText: true, style: { minWidth: 0 } } as const;

/** A risk heading, its group, and the model's line under it. */
function RiskLine({
  tag,
  group,
  heading,
  note,
  width,
}: {
  tag: string;
  group: string | null;
  heading: string;
  note?: string;
  width: number;
}) {
  // The desktop and the web wrap a group the reading column has no room for
  // under its start; the terminal row ends at the pane's edge.
  const nativePaneChrome = useUiCapabilities().nativePaneChrome === true;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box height={nativePaneChrome ? undefined : 1} flexDirection="row" gap={1} overflow={nativePaneChrome ? undefined : "hidden"}>
        <Text fg={colors.textBright} {...(nativePaneChrome ? NATIVE_KEEP : {})}>{tag}</Text>
        {group ? <Text fg={colors.textDim} {...(nativePaneChrome ? NATIVE_WRAP : {})}>{group}</Text> : null}
      </Box>
      <Prose
        text={heading}
        width={width}
        color={colors.text}
      />
      {note ? (
        <Prose
          text={note}
          width={width}
          color={colors.textDim}
          prefix="  "
        />
      ) : null}
    </Box>
  );
}

const NO_RISK_FACTORS = "This 10-K lists no risk factors.";

const RISK_WALL: ProFeatureWallCopy = {
  placement: "risk-wall",
  action: "read risk factors",
  title: "Risk factors are part of Gloom Cloud Pro.",
  message: "Every 10-K's risk factors grouped by theme, with what was added, dropped or rewritten since the year before.",
  lock: RISK_LOCK,
};

interface RiskFactorsPaneProps {
  focused: boolean;
  width: number;
  height: number;
  /** Inside Ticker Research, whose own tab strip keeps h/l and the arrows. */
  nested?: boolean;
}

export function RiskFactorsResearchTab(props: { focused: boolean; width: number; height: number }) {
  return <RiskFactorsPane {...props} nested />;
}

export function RiskFactorsPane(props: RiskFactorsPaneProps) {
  const { wall, guard } = useProFeatureWall(RISK_WALL, props);
  return wall ?? <RiskFactorsReader {...props} guard={guard} />;
}

function RiskFactorsReader({
  focused,
  width,
  nested = false,
  guard,
}: RiskFactorsPaneProps & { guard: ReadGuard }) {
  const { symbol, ticker: boundTicker } = useBoundTicker();
  const ticker = symbol ? symbol.toUpperCase() : null;
  const listing = useIssuerListing(boundTicker);
  const displayScope = useCloudDisplayScope();
  const exchange = boundTicker?.metadata.exchange;
  const request = useMemo(() => ({ listing, displayScope, exchange }), [listing, displayScope, exchange]);
  const openFilingLink = useOpenFilingLink();

  // The year is remembered with the pane; the ticker it was chosen on is the
  // one the pane opened with, so a restored year applies to it.
  const [selectedYear, setSelectedYear] = usePluginPaneState<number | null>("filingYear", null);
  const [selectedTicker, setSelectedTicker] = useState<string | null>(ticker);
  const listLoader = useCallback((force: boolean) => guard(loadRiskReports(ticker!, { ...request, force })), [guard, request, ticker]);
  const list = useAsyncResource(ticker && displayScope ? listLoader : null, {
    clearOnError: isPermanentClientError,
    initialData: () => getSavedRiskReports(ticker!, request),
  });
  const years = useMemo(() => (list.data?.reports ?? []).map((entry) => entry.reportYear).sort((a, b) => b - a), [list.data]);
  // Null follows the newest discovered filing; an explicit choice stays on that year.
  const year = selectedTicker === ticker && selectedYear !== null
    ? selectedYear : years[0] ?? null;
  const reportLoader = useCallback((force: boolean) => guard(loadRiskReport(ticker!, year!, { ...request, force })), [guard, request, ticker, year]);
  const detail = useAsyncResource(ticker && displayScope && year !== null ? reportLoader : null, {
    clearOnError: isPermanentClientError,
    initialData: () => getSavedRiskReport(ticker!, year!, request),
  });
  const report = detail.data;
  // A copy saved earlier answering a failed refresh says when it was saved, in the footer every pane uses, not as an error.
  const listError = list.error ?? (list.data?.savedAt == null ? list.data?.refreshError : null) ?? null;
  const reportError = detail.error ?? (report?.savedAt == null ? report?.refreshError : null) ?? null;
  const refresh = useCallback(() => {
    list.reload();
    if (year !== null) detail.reload();
  }, [list.reload, detail.reload, year]);
  const openFiling = useCallback(() => {
    if (report?.docUrl) openFilingLink(report.docUrl, { symbol: ticker });
  }, [openFilingLink, report, ticker]);
  const selectYear = useCallback((next: number) => {
    setSelectedTicker(ticker);
    setSelectedYear(next);
  }, [setSelectedYear, ticker]);
  const { scrollRef, yearStrip, yearFilters, yearHint } = useFilingYearReader({
    years,
    year,
    onSelectYear: selectYear,
    tabForm: "10-K",
    filterLabel: "10-K",
    focused,
    nested,
    scope: "risk-factors",
    documentKey: `${ticker}:${year}`,
    refresh,
  });

  usePaneFooter(RISK_FACTORS_PANE_ID, () => {
    const info: PaneFooterSegment[] = [];
    if (list.loading || detail.loading)
      info.push({ id: "loading", progress: true, parts: [{ text: "loading", tone: "muted" }] });
    if (listError) info.push({ id: "list-error", notice: tf("The list of annual reports could not be loaded: {reason}", { reason: listError }), parts: [{ text: `Report list: ${listError}`, tone: "warning" }] });
    if (reportError) info.push({ id: "report-error", notice: tf("The {year} annual report could not be loaded: {reason}", { year: String(year), reason: reportError }), parts: [{ text: `${year} report: ${reportError}`, tone: "warning" }] });
    info.push(...savedCopyFooterInfo([list.data?.savedAt, report?.savedAt], list.loading || detail.loading));
    const hints: PaneHint[] = report?.docUrl
      ? [{ id: "open", key: "o", label: "pen filing", onPress: openFiling }]
      : [];
    if (ticker && yearHint) hints.push(yearHint);
    return { info, hints };
  }, [list.loading, detail.loading, listError, reportError, list.data, report, year, openFiling, ticker, yearHint]);

  const bodyWidth = Math.max(12, width - 2);
  const proseWidth = Math.min(bodyWidth, READING_WIDTH);

  if (!ticker) return <EmptyState title="Select a ticker." />;
  if (!report && !list.data && list.loading) return <PaneStatusBody loading align="center" loadingLabel="Loading risk factors..." />;
  if (!list.data && listError && year === null) return <PaneStatusBody error={listError} errorTitle="Could not load risk reports." />;
  if (year === null) return <EmptyState title={noRiskFactorsTitle(ticker)} />;

  const diff = report?.diff ?? null;
  // A smaller reporting company's 10-K need not list risk factors. Its report
  // has none to read or compare, only the filing to open.
  const listsNone = report ? report.listsNoRiskFactors === true || report.riskCount === 0 : false;
  // A choice of years names the year in the tabs or the filter; a single
  // report says which one it is here.
  const meta = report
    ? [
        years.length > 1 ? null : `${report.reportYear} 10-K`,
        `Filed ${formatFilingDate(report.filingDate || report.filedAt?.slice(0, 10), "unavailable")}`,
        listsNone ? null : `updated ${formatShortDate(report.updatedAt, { day: "2-digit", fallback: "unavailable" })}`,
        diff || listsNone ? null : "no prior year on file",
      ].filter(Boolean).join(" · ")
    : "";

  return (
    <Box
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      flexBasis={0}
      minHeight={0}
      overflow="hidden"
    >
      {yearStrip}
      {(yearFilters.length > 0 || meta) && <QueryBar width={width} filters={yearFilters} meta={meta || undefined} />}
      {report && diff ? (
        <StatGrid width={width} items={[
          { id: "new", label: "New", value: String(diff.added.length) },
          { id: "dropped", label: "Dropped", value: String(diff.removed.length) },
          { id: "reworded", label: "Reworded", value: String(diff.reworded.length) },
        ]} />
      ) : null}
      <ScrollBox
        ref={scrollRef}
        flexGrow={1}
        flexShrink={1}
        flexBasis={0}
        minHeight={0}
        scrollY
        paddingX={1}
      >
        {report && listsNone ? (
          <PaneStatusBody empty emptyTitle={report.overview || NO_RISK_FACTORS} />
        ) : report ? (
          // The reading column on the desktop and the web; the terminal keeps its body width.
          <ReaderMeasure width={bodyWidth}>
            {report.overview ? (
              <Box flexDirection="column">
                <SectionHeading
                  title={diff ? "What the Changes Say" : "What Dominates"}
                />
                <BulletList items={report.overview.split("\n")} width={proseWidth} color={colors.text} />
              </Box>
            ) : null}
            {diff ? (
              <Box flexDirection="column">
                <SectionHeading marginTop={report.overview ? 1 : 0} title="What Changed" />
                {diff.added.length === 0 &&
                diff.removed.length === 0 &&
                diff.reworded.length === 0 ? (
                  <Prose
                    text="Every risk carried over with its text substantially unchanged."
                    width={proseWidth}
                    color={colors.textDim}
                  />
                ) : null}
                {diff.added.map((index) => (
                  <RiskLine
                    key={`new-${index}`}
                    tag="NEW"
                    group={report.risks[index]?.group ?? null}
                    heading={report.risks[index]?.heading ?? ""}
                    note={noteFor(report.notes.added, index)}
                    width={proseWidth}
                  />
                ))}
                {diff.removed.map((risk, index) => (
                  <RiskLine
                    key={`dropped-${risk.heading}`}
                    tag="DROPPED"
                    group={risk.group}
                    heading={risk.heading}
                    note={noteFor(report.notes.removed, index)}
                    width={proseWidth}
                  />
                ))}
                {diff.reworded.map((item) => (
                  <RiskLine
                    key={`reworded-${item.index}`}
                    // Named as the count over the list names them.
                    tag={`${Math.round((1 - item.similarity) * 100)}% REWORDED`}
                    group={report.risks[item.index]?.group ?? null}
                    heading={report.risks[item.index]?.heading ?? ""}
                    note={noteFor(report.notes.reworded, item.index)}
                    width={proseWidth}
                  />
                ))}
              </Box>
            ) : report.notes.top.length > 0 ? (
              <Box flexDirection="column">
                <SectionHeading marginTop={report.overview ? 1 : 0} title="Most Specific to the Company" />
                {report.notes.top.map((note) => (
                  <RiskLine
                    key={`top-${note.index}`}
                    tag={String(note.index + 1).padStart(2, "0")}
                    group={report.risks[note.index]?.group ?? null}
                    heading={report.risks[note.index]?.heading ?? ""}
                    note={note.text}
                    width={proseWidth}
                  />
                ))}
              </Box>
            ) : null}
            <Box flexDirection="column">
              {/* The title names the pane; the heading only marks where the list starts after another section. */}
              {report.overview || diff || report.notes.top.length > 0 ? <SectionHeading marginTop={1} title="All Risk Factors" /> : null}
              {report.risks.map((risk, index) => (
                <Prose
                  key={`${index}-${risk.heading}`}
                  text={risk.heading}
                  width={proseWidth}
                  color={colors.text}
                  prefix={`${String(index + 1).padStart(2, "0")} `}
                />
              ))}
            </Box>

          </ReaderMeasure>
        ) : reportError ? (
          <PaneStatusBody error={reportError} errorTitle={`Could not load ${year} risk report.`} />
        ) : (
          <Spinner label="Loading..." />
        )}
      </ScrollBox>
    </Box>
  );
}
