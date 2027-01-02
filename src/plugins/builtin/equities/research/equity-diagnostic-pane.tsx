import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  CloudEquityDiagnosticCoverage,
  CloudEquityDiagnosticEvidence,
  CloudEquityDiagnosticFinding,
  CloudEquityDiagnosticFindingKind,
  CloudEquityDiagnosticMode,
  CloudEquityDiagnosticResponse,
} from "../../../../api-client";
import { ApiRequestError } from "../../../../api-client/errors";
import { Badge, BulletList, Button, DetailScrollBody, EmptyState, PaneStatusBody, Prose, SectionHeading, Spinner, StatGrid, usePaneFooter, usePaneMenuItems, usePaneTabs } from "../../../../components";
import { loadFailureNotice, usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { choiceDialog, ExternalLinkText, PaneLinkMenu } from "../../../../components/ui";
import { formatDay, formatDaysInText } from "../../../../utils/day-format";
import { t, tf } from "../../../../i18n";
import { colors } from "../../../../theme/colors";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../ui";
import { useOptionalDialog } from "../../../../ui/dialog";
import { formatShortDate } from "../../../../utils/datetime-format";
import { refusalWall, refusedForPro } from "../../shared/cloud-denied";
import { ProWall, SignInWall, useCloudPlanAction, useCloudUpgradeAction } from "../../../cloud-ui";
import { useCloudDisplayScope, usePlanAccess } from "../../../../api-client/plan-access";
import { useOpenFilingLink } from "../../shared/open-filing";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import { resolveTickerInstrumentKind } from "../../../../tickers/instrument-kind";
import { usePluginPaneState } from "../../../runtime";
import { logFailure } from "../../../../utils/log-failure";
import { requestDiagnostic } from "./diagnostic-request";
import { diagnosticListing, type DiagnosticListing } from "./diagnostic";
import { MarketReview, useDiagnosticMarket } from "./diagnostic-market";
import { errorMessage } from "../../../../utils/errors";
import { parseInstant } from "../../../../utils/utc-time";

const FOOTER_ID = "equity-diagnostic";
/** What the diagnostic holds, said on its wall with and without an account. */
const DIAGNOSTIC_SUMMARY = "An on-demand review of one company's filings, financials, ownership, and news, with red flags, anomalies, and green flags cited back to their source.";
/** Width of the "Observed"/"Reading" label column before the layout stacks. */
const LABEL_WIDTH = 10;
const STACK_BELOW_WIDTH = 44;

interface DiagnosticFailure {
  status?: number;
  message: string;
  cause: unknown;
}

function toFailure(error: unknown): DiagnosticFailure {
  return {
    status: error instanceof ApiRequestError ? error.status : undefined,
    message: errorMessage(error),
    cause: error,
  };
}

function failureText(failure: DiagnosticFailure): string {
  if (failure.status === 429) {
    const wait = failure.cause instanceof ApiRequestError ? failure.cause.retryAfterMs : undefined;
    return wait ? tf("Review limit reached. Try again in {minutes} min.", { minutes: Math.ceil(wait / 60_000) })
      : t("Rate limited. Try again in a moment.");
  }
  if (failure.cause instanceof Error && failure.cause.name === "TimeoutError") return t("The review took too long. Try again.");
  if (failure.status != null && failure.status >= 500) return t("Diagnostic service is unavailable.");
  return failure.message;
}

interface DiagnosticRead {
  report: CloudEquityDiagnosticResponse | null;
  loading: boolean;
  failure: DiagnosticFailure | null;
}

/** The parent keys this component by account and listing. Keep a report through a
 * failed refresh, but never through a refusal. */
function useEquityDiagnostic(symbol: string, exchange: string, scope: string | null) {
  const [request, setRequest] = useState<{ mode: CloudEquityDiagnosticMode }>({ mode: "cache-first" });
  const [state, setState] = useState<DiagnosticRead>({ report: null, loading: true, failure: null });
  useEffect(() => {
    if (!scope) return;
    const flight = requestDiagnostic(scope, symbol, exchange, request.mode);
    let active = true;
    flight.promise.then((report) => {
      if (active) setState({ report, loading: false, failure: null });
    }).catch((error: unknown) => {
      if (!active) return;
      const failure = toFailure(error);
      const denied = [401, 402, 403].includes(failure.status ?? 0);
      setState((current) => ({ report: denied ? null : current.report, loading: false, failure }));
    });
    return () => {
      active = false;
      flight.release();
    };
  }, [request, scope, symbol, exchange]);

  const load = useCallback((mode: CloudEquityDiagnosticMode) => {
    setState((current) => ({ ...current, loading: true, failure: null }));
    setRequest({ mode });
  }, []);
  return { ...state, load };
}

function verdictLabel(verdict: CloudEquityDiagnosticResponse["verdict"]): string {
  switch (verdict) {
    case "risk_skewed": return t("Risk skewed");
    case "opportunity_skewed": return t("Opportunity skewed");
    case "balanced": return t("Balanced");
    default: return t("Unclear");
  }
}

function verdictColor(verdict: CloudEquityDiagnosticResponse["verdict"]): string {
  switch (verdict) {
    case "risk_skewed": return colors.negative;
    case "opportunity_skewed": return colors.positive;
    case "balanced": return colors.text;
    default: return colors.textDim;
  }
}

function findingColor(kind: CloudEquityDiagnosticFindingKind): string {
  switch (kind) {
    case "red_flag": return colors.negative;
    case "green_flag": return colors.positive;
    default: return colors.warning;
  }
}

function severityLabel(severity: CloudEquityDiagnosticFinding["severity"]): string {
  if (severity >= 3) return t("HIGH");
  if (severity === 2) return t("MEDIUM");
  return t("LOW");
}

function coverageColor(status: CloudEquityDiagnosticCoverage["status"]): string {
  if (status === "available") return colors.textDim;
  return status === "failed" ? colors.warning : colors.textMuted;
}

function coverageLabel(status: CloudEquityDiagnosticCoverage["status"]): string {
  switch (status) {
    case "available": return t("available");
    case "no_data": return t("no data");
    case "unsupported": return t("unsupported");
    default: return t("failed");
  }
}

function percent(value: number): string {
  const scaled = value <= 1 ? value * 100 : value;
  return `${Math.round(scaled)}%`;
}

function citationLabel(evidence: CloudEquityDiagnosticEvidence): string {
  const date = evidence.asOf?.slice(0, 10);
  return formatDaysInText(date && !evidence.label.includes(date) ? `${evidence.label} · ${date}` : evidence.label);
}

const DATASETS: Record<string, string> = {
  identity_profile_quote_fundamentals: "Company and quote",
  financial_statements: "Financial statements",
  price_history: "Price history",
  institutional_holders: "Institutional holders",
  short_interest: "Short interest",
  analyst_research: "Analyst research",
  corporate_actions: "Corporate actions",
  sec_filings: "SEC filings",
  sec_form4: "SEC Form 4",
  sec_filing_content: "SEC filing text",
  news: "News",
};

function sortFindings(findings: readonly CloudEquityDiagnosticFinding[]): CloudEquityDiagnosticFinding[] {
  return [...findings].sort((left, right) => (
    right.severity - left.severity || right.confidence - left.confidence
  ));
}

const FINDING_SECTION_ORDER: readonly CloudEquityDiagnosticFindingKind[] = ["red_flag", "anomaly", "green_flag"];

interface CitedSource {
  id: string;
  label: string;
  finding: string;
  url: string;
}

/**
 * The linked evidence behind the findings on screen, in reading order: the
 * preview's one finding, or every section of the full report.
 */
function citedSources(report: CloudEquityDiagnosticResponse): CitedSource[] {
  const evidenceById = new Map(report.evidence.map((evidence) => [evidence.id, evidence]));
  const sorted = sortFindings(report.findings);
  const findings = report.access === "preview"
    ? report.findings.slice(0, 1)
    : FINDING_SECTION_ORDER.flatMap((kind) => sorted.filter((finding) => finding.kind === kind));
  const sources: CitedSource[] = [];
  const seen = new Set<string>();
  for (const finding of findings) {
    for (const evidenceId of finding.evidenceIds) {
      const evidence = evidenceById.get(evidenceId);
      if (!evidence?.url || seen.has(evidence.id)) continue;
      seen.add(evidence.id);
      sources.push({ id: evidence.id, label: citationLabel(evidence), finding: finding.title, url: evidence.url });
    }
  }
  return sources;
}

/** Label plus body text, stacked instead of columned once the pane gets narrow. */
function LabeledText({ label, text: value, width, color }: {
  label: string;
  text: string;
  width: number;
  color: string;
}) {
  if (width < STACK_BELOW_WIDTH) {
    return (
      <Box flexDirection="column" width={width}>
        <Box height={1}><Text fg={colors.textMuted}>{t(label)}</Text></Box>
        <Prose text={value} width={width} color={color} />
      </Box>
    );
  }

  return (
    <Box flexDirection="row" width={width}>
      <Box width={LABEL_WIDTH} flexShrink={0}>
        <Text fg={colors.textMuted}>{t(label)}</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} minWidth={0}>
        <Prose text={value} width={width - LABEL_WIDTH} color={color} />
      </Box>
    </Box>
  );
}

function FindingView({ finding, evidenceById, width, openCitation }: {
  openCitation: (url: string) => void;
  finding: CloudEquityDiagnosticFinding;
  evidenceById: Map<string, CloudEquityDiagnosticEvidence>;
  width: number;
}) {
  const kindColor = findingColor(finding.kind);
  const citations = finding.evidenceIds
    .map((id) => evidenceById.get(id))
    .filter((evidence): evidence is CloudEquityDiagnosticEvidence => !!evidence);

  return (
    <Box flexDirection="column" width={width}>
      <Box flexDirection="row" width={width} gap={1}>
        <Badge color={kindColor} label={severityLabel(finding.severity)} />
        <Box flexDirection="column" flexGrow={1} minWidth={0}>
          <Prose text={finding.title} width={Math.max(8, width - LABEL_WIDTH)} color={colors.textBright} attributes={TextAttributes.BOLD} />
        </Box>
      </Box>
      <LabeledText label="Observed" text={formatDaysInText(finding.observation)} width={width} color={colors.text} />
      <LabeledText label="Reading" text={formatDaysInText(finding.interpretation)} width={width} color={colors.textDim} />
      <Text fg={colors.textMuted}>{tf("{value} confidence", { value: percent(finding.confidence) })}</Text>
      {citations.map((evidence) => evidence.url
        ? <ExternalLinkText key={evidence.id} url={evidence.url} label={citationLabel(evidence)} color={colors.textDim} onOpen={openCitation} />
        : <Prose key={evidence.id} width={width} text={citationLabel(evidence)} color={colors.textMuted} figures={false} />)}
    </Box>
  );
}

function FindingSection({ heading, findings, evidenceById, width, openCitation }: {
  openCitation: (url: string) => void;
  heading: string;
  findings: CloudEquityDiagnosticFinding[];
  evidenceById: Map<string, CloudEquityDiagnosticEvidence>;
  width: number;
}) {
  if (findings.length === 0) return null;
  return (
    <Box flexDirection="column" width={width} gap={1}>
      <SectionHeading title={heading} />
      {findings.map((finding) => (
        <FindingView key={finding.id} finding={finding} evidenceById={evidenceById} width={width} openCitation={openCitation} />
      ))}
    </Box>
  );
}

function CoverageSection({ coverage, width }: {
  coverage: CloudEquityDiagnosticCoverage[];
  width: number;
}) {
  const supported = coverage.filter((entry) => entry.status !== "unsupported");
  const available = supported.filter((entry) => entry.status === "available");
  const outside = coverage.filter((entry) => entry.status === "unsupported");
  const name = (entry: CloudEquityDiagnosticCoverage) => t(DATASETS[entry.dataset] ?? entry.dataset.replaceAll("_", " "));
  return (
    <>
      <SectionHeading title={tf("{count} of {total} checks available", { count: available.length, total: supported.length })} />
      {supported.map((entry) => (
        <Box key={entry.dataset} flexDirection="column" width={width}>
          <Box flexDirection="row" gap={1} flexWrap="wrap">
            <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{name(entry)}</Text>
            <Badge label={coverageLabel(entry.status)} color={coverageColor(entry.status)} />
            {entry.asOf && <Text fg={colors.textDim}>{formatDay(entry.asOf)}</Text>}
          </Box>
          {entry.note && <Prose width={width} text={entry.note} color={colors.textDim} />}
        </Box>
      ))}
      {outside.length > 0 && <Box flexDirection="column" width={width}>
        <SectionHeading title="Outside this market" />
        <Prose width={width} text={outside.map(name).join(" · ")} color={colors.textDim} />
      </Box>}
    </>
  );
}

function ReportView({ report, width, openCitation }: {
  openCitation: (url: string) => void;
  report: CloudEquityDiagnosticResponse;
  width: number;
}) {
  const evidenceById = useMemo(
    () => new Map(report.evidence.map((evidence) => [evidence.id, evidence])),
    [report.evidence],
  );
  const sorted = useMemo(() => sortFindings(report.findings), [report.findings]);
  const byKind = (kind: CloudEquityDiagnosticFindingKind) => sorted.filter((finding) => finding.kind === kind);
  const red = byKind("red_flag"), anomalies = byKind("anomaly"), green = byKind("green_flag");
  return (
    <>
      {report.status === "insufficient_data"
        ? <Prose width={width} text={report.summary || t("Not enough coverage to review this company yet.")} />
        : <>
          <Box flexDirection="column" width={width}>
            {report.companyName && <Prose text={report.companyName} width={width} color={colors.textBright} attributes={TextAttributes.BOLD} />}
            <Box flexDirection="row" gap={1} flexWrap="wrap">
              <Badge label={verdictLabel(report.verdict)} color={verdictColor(report.verdict)} />
              <Text fg={colors.textDim}>{tf("{value} confidence", { value: percent(report.confidence) })}</Text>
            </Box>
          </Box>
          <Prose text={formatDaysInText(report.summary)} width={width} />
          <StatGrid width={width} items={[
            { label: "Red Flags", value: String(red.length), color: findingColor("red_flag") },
            { label: "Anomalies", value: String(anomalies.length), color: findingColor("anomaly") },
            { label: "Green Flags", value: String(green.length), color: findingColor("green_flag") },
          ]} />
        </>}
      {report.watchItems.length > 0 && (
        <Box flexDirection="column" width={width}>
          <SectionHeading title="Watch Items" />
          <BulletList items={report.watchItems.map((item) => formatDaysInText(item))} width={width} />
        </Box>
      )}
      <FindingSection heading="Red Flags" findings={red} evidenceById={evidenceById} width={width} openCitation={openCitation} />
      <FindingSection heading="Anomalies" findings={anomalies} evidenceById={evidenceById} width={width} openCitation={openCitation} />
      <FindingSection heading="Green Flags" findings={green} evidenceById={evidenceById} width={width} openCitation={openCitation} />
    </>
  );
}

function PreviewReportView({ report, width, onUpgrade, onPlan, openCitation }: {
  openCitation: (url: string) => void;
  report: CloudEquityDiagnosticResponse;
  width: number;
  onUpgrade: () => void;
  onPlan: () => void;
}) {
  const evidenceById = useMemo(
    () => new Map(report.evidence.map((evidence) => [evidence.id, evidence])),
    [report.evidence],
  );
  const finding = report.findings[0];
  const meta = [
    report.companyName,
    t("Free preview"),
    finding && t(finding.kind === "red_flag" ? "Red flag" : finding.kind === "green_flag" ? "Green flag" : "Anomaly"),
  ].filter(Boolean).join(" · ");

  return (
    <Box flexDirection="column" width={width} gap={1}>
      <Prose text={meta} width={width} color={colors.textMuted} />
      {finding
        ? <FindingView finding={finding} evidenceById={evidenceById} width={width} openCitation={openCitation} />
        : <EmptyState title="No preview finding is available for this company yet." />}
      <Box flexDirection="column" width={width}>
        <SectionHeading title="Unlock the Full Diagnostic" />
        <Prose
          text={t("See the overall verdict, every red flag, anomaly, green flag, and watch item.")}
          width={width}
          color={colors.text}
        />
        <Box flexDirection="row" marginTop={1} gap={1} flexWrap="wrap">
          <Button label={t("Upgrade to Pro")} onPress={onUpgrade} />
          <Button label={t("Manage account")} variant="secondary" onPress={onPlan} />
        </Box>
      </Box>
    </Box>
  );
}

interface ViewProps {
  focused: boolean;
  width: number;
  height: number;
}

export function EquityDiagnosticView(props: ViewProps) {
  const { symbol, ticker, contract, error } = usePaneTickerIdentity();
  const exchange = ticker?.metadata.exchange ?? "";
  const kind = resolveTickerInstrumentKind(ticker);
  const listing = useMemo(() => diagnosticListing(symbol ?? "", exchange, kind), [symbol, exchange, kind]);
  const scope = useCloudDisplayScope();
  if (error) return <PaneStatusBody error={error} />;
  if (!symbol) return <PaneStatusBody empty emptyTitle="Select a ticker." emptyMessage="Move the cursor in a list pane to populate this view." />;
  if (!scope) return <PaneStatusBody loading width={props.width} height={props.height} />;
  return <Diagnostic key={JSON.stringify([scope, listing, contract])} {...props} listing={listing} scope={scope} contract={contract} />;
}

function Diagnostic({ focused, width, height, listing, scope, contract }: ViewProps & {
  listing: DiagnosticListing;
  scope: string;
  contract: ReturnType<typeof usePaneTickerIdentity>["contract"];
}) {
  const { symbol, exchange, company } = listing;
  const access = usePlanAccess();
  const openUpgrade = useCloudUpgradeAction("diag-preview");
  const openPlan = useCloudPlanAction();
  const [chosen, setChosen] = usePluginPaneState<string>("diagnosticView", access.emailVerified ? "review" : "market");
  // Moving through a watchlist on Market must not spend company reviews. Keep
  // an already requested review alive when the reader switches to prices.
  const [requested, setRequested] = useState(chosen !== "market");
  const { report, loading, failure, load } = useEquityDiagnostic(symbol, exchange, company && requested ? scope : null);
  const refused = refusalWall(failure?.cause, access);
  const walled = refused !== null;
  const market = useDiagnosticMarket(listing, contract);
  const select = useCallback((value: string) => {
    if (value !== "market") setRequested(true);
    setChosen(value);
  }, [setChosen]);
  const tabs = [
    { value: "review", label: "Company review" }, { value: "market", label: "Market" },
    ...(report?.coverage.length ? [{ value: "coverage", label: "Data coverage" }] : []),
  ];
  const view = !company ? "market" : tabs.some((tab) => tab.value === chosen) ? chosen : "review";
  const { strip, rows } = usePaneTabs(company ? { tabs, activeValue: view, onSelect: select, focused, dense: true } : null);
  const bodyHeight = Math.max(1, height - rows);
  const marketShown = view === "market" || (view === "review" && !walled && access.emailVerified && (!report || report.status === "insufficient_data"));
  const reviewing = company && view !== "market" && loading && access.emailVerified;
  const reportShown = view === "review" && !!report && !walled;
  const refresh = useCallback(() => {
    if (view === "market") {
      market.prices.reload();
      if (market.supported) market.filings.reload();
    } else load(report && access.hasProAccess ? "refresh" : "cache-first");
  }, [view, market.prices.reload, market.filings.reload, market.supported, report, access.hasProAccess, load]);
  const canRefresh = view === "market" ? !market.prices.loading && !market.filings.loading : !walled && !loading;
  usePaneRefreshKey(refresh, { focused, enabled: canRefresh });
  usePaneMenuItems("diagnostic:refresh", () => canRefresh ? [
    { id: "refresh", label: t("Refresh"), onSelect: refresh },
  ] : null, [canRefresh, refresh]);

  const sources = useMemo(() => marketShown ? market.sources : reportShown && report ? citedSources(report) : [],
    [market.sources, marketShown, report, reportShown]);
  const openFilingLink = useOpenFilingLink();
  const openCitation = useCallback((url: string) => openFilingLink(url, { symbol }), [openFilingLink, symbol]);
  const dialog = useOptionalDialog();
  const openSource = useCallback(() => {
    const [only] = sources;
    if (!only) return;
    if (sources.length === 1 || !dialog) {
      openCitation(only.url);
      return;
    }
    choiceDialog(dialog, {
      title: t("Open Source"),
      choices: sources.map((source) => ({ id: source.id, label: source.label, description: source.finding })),
      logSource: "research.equity-diagnostic-pane",
      logMessage: "Open diagnostic source choices failed",
    }).then((sourceId) => {
      const source = sources.find((entry) => entry.id === sourceId);
      if (source) openCitation(source.url);
    }).catch(logFailure("research.equity-diagnostic-pane", "Open source failed"));
  }, [dialog, openCitation, sources]);

  // The preview's pitch sits in the body, not an empty state, so its buttons
  // reach the keyboard through the pane menu instead of Enter.
  const previewShown = reportShown && report?.access === "preview";
  usePaneMenuItems("equity-diagnostic:upgrade", () => previewShown ? [
    { id: "upgrade", label: t("Upgrade to Pro"), onSelect: () => openUpgrade() },
    { id: "manage-account", label: t("Manage account"), onSelect: openPlan },
  ] : null, [openPlan, openUpgrade, previewShown]);

  // The UTC day the report was written (`27 Nov`, with its year when not this one's), when it is not today's.
  const generatedAt = report && view !== "market" ? parseInstant(report.generatedAt) : Number.NaN;
  const generatedIso = Number.isFinite(generatedAt) ? new Date(generatedAt).toISOString() : null;
  const todayIso = new Date().toISOString();
  const generatedDay = generatedIso && generatedIso.slice(0, 10) !== todayIso.slice(0, 10)
    ? formatShortDate(generatedAt, { utc: true, year: generatedIso.slice(0, 4) === todayIso.slice(0, 4) ? false : "numeric" }) : null;
  usePaneFooter(FOOTER_ID, () => ({
    info: [
      ...(reviewing ? [{ id: "loading", progress: true, parts: [{ text: t("scanning"), tone: "muted" as const }] }] : []),
      ...(failure && reportShown ? [{ id: "error", notice: loadFailureNotice(failureText(failure)), parts: [{ text: failureText(failure), tone: "warning" as const }] }] : []),
      ...(view !== "market" && report?.access === "full" && report.status === "partial"
        ? [{ id: "partial", notice: t("This report is incomplete: some of its checks could not run."), parts: [{ text: t("partial"), tone: "warning" as const }] }]
        : []),
      ...(view !== "market" && report?.stale ? [{ id: "stale", notice: t("This report is out of date."), parts: [{ text: t("stale"), tone: "warning" as const }] }] : []),
      ...(generatedDay ? [{ id: "generated", parts: [{ text: tf("generated {date}", { date: generatedDay }), tone: "muted" as const }] }] : []),
    ],
    hints: sources.length > 0
      ? [{ id: "source", key: "o", label: "pen source", title: sources.length > 1 ? "Open Source…" : "Open Source", onPress: openSource }]
      : [],
  }), [failure, generatedDay, openSource, report, reviewing, sources.length, view, reportShown]);

  const { nativePaneChrome } = useUiCapabilities();
  // The terminal scrollbar sits beside the chart’s right-hand scale.
  const contentWidth = Math.max(12, width - (nativePaneChrome ? 2 : 4));

  const body = () => {
    if (view === "review") {
      if (refused === "sign-in" || refused === "verify-email") {
        return <SignInWall placement="diag-signin" width={width} height={bodyHeight} symbol={symbol} exchange={exchange}
          action="run the Equity Diagnostic" message={DIAGNOSTIC_SUMMARY} needsVerification={refused === "verify-email"} pro={refusedForPro(failure?.cause)} />;
      }
      if (refused === "pro") return <ProWall placement="diag-wall" width={width} height={bodyHeight} symbol={symbol} exchange={exchange}
        title="The Equity Diagnostic is part of Gloom Cloud Pro." message={DIAGNOSTIC_SUMMARY} />;
      if (!report && !marketShown) return failure
        ? <PaneStatusBody error={failureText(failure)} retry={{ onRetry: refresh }} />
        : <PaneStatusBody loading width={width} height={bodyHeight} />;
    }
    return (
      <DetailScrollBody resetScrollKey={view}>
        <PaneLinkMenu>
          <Box flexDirection="column" gap={1} width={contentWidth}>
            {view === "review" && !report && (failure
              ? <EmptyState title={failureText(failure)} status="error" retry={{ onRetry: refresh }} />
              : <Spinner label={t("Reviewing evidence…")} />)}
            {view === "coverage" && report && <CoverageSection coverage={report.coverage} width={contentWidth} />}
            {reportShown && report && (report.access === "preview"
              ? <PreviewReportView openCitation={openCitation} report={report} width={contentWidth} onUpgrade={openUpgrade} onPlan={openPlan} />
              : <ReportView openCitation={openCitation} report={report} width={contentWidth} />)}
            {marketShown && <MarketReview market={market} width={contentWidth} focused={focused} />}
          </Box>
        </PaneLinkMenu>
      </DetailScrollBody>
    );
  };
  return <Box flexDirection="column" width={width} height={height}>{strip}{body()}</Box>;
}
