import { MISSING_VALUE } from "../../../../utils/format";
import { daysInTextCell } from "../../../../components/ui/day-cell";
import { formatDaysInText } from "../../../../utils/day-format";
import { enrollmentBasis, enrollmentSeries, enrollmentValue } from "./history";
import { useCallback, useMemo, useRef } from "react";
import type { CatalystDetail, CatalystEvent } from "../../../../api-client/catalysts";
import { ActionRow, ChartTableHeader, DataTableView, KeyValueRow, PaneStatusBody, Section, usePagedRows, usePaneStatusFooter, usePaneTabs, useChartTableSelection, type DataTableColumn, useTableLoadMore, type PageRequest } from "../../../../components";
import { usePluginPaneState } from "../../../../public/react";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, ScrollBox, Text, useUiCapabilities, type ScrollBoxRenderable } from "../../../../ui";
import { publicTickerKey } from "../../../../utils/exchanges";
import { useOpenFilingLink } from "../../shared/open-filing";
import { UpgradeLabel } from "../../../cloud-ui";
import { CATALYST_DATE_WITHHELD, catalystAgency, catalystChangeText, catalystDateBasis, catalystDateCell, catalystDateText, catalystDateWithheld, catalystFacts, catalystLabel, catalystShownStatus } from "./model";
import { humanLabel } from "../../shared/research-cells";
import { usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { loadCatalystDetail } from "./client";
import { parseInstant, readerZoneLabel } from "../../../../utils/utc-time";

/** The listing an SEC filing behind the event is read under: its one listed party; none when several are. */
function filerListing(event: Pick<CatalystEvent, "parties">): string | null {
  const listed = event.parties.filter((party) => party.ticker);
  return listed.length === 1 ? publicTickerKey(listed[0]!.ticker!, listed[0]!.exchange ?? undefined) : null;
}
function Evidence({ event, width, height }: { event: CatalystEvent; width: number; height: number }) {
  const colors = useThemeColors();
  const desktop = !!useUiCapabilities().nativePaneChrome;
  const openFilingLink = useOpenFilingLink();
  const facts = catalystFacts(event);
  const procedures = Array.isArray(event.metadata?.proceduralStatements) ? event.metadata.proceduralStatements.filter((value): value is string => typeof value === "string") : [];
  const documents = Array.isArray(event.metadata?.documents) ? event.metadata.documents.filter((value): value is { url: string; title?: string; label?: string } => !!value && typeof value === "object" && "url" in value && typeof value.url === "string" && /^https?:\/\//.test(value.url)) : [];
  return <ScrollBox scrollY width={width} height={desktop ? undefined : height} flexGrow={1} flexBasis={0} contentOptions={{ paddingX: 1 }}>
    <KeyValueRow label="Classification" value={`${catalystLabel(event.type)} · ${catalystAgency(event.agency)} · ${event.country ?? event.jurisdiction}`} labelWidth={18} />
    <KeyValueRow label="Status" value={humanLabel(catalystShownStatus(event))} detail={`Revision ${event.revision}`} labelWidth={18} />
    <KeyValueRow label="Announced" value={catalystDateText(event, "announced")} labelWidth={18} />
    {event.effectiveDate ? <KeyValueRow label={catalystDateBasis(event, "effective")} value={catalystDateText(event, "effective")} labelWidth={18} /> : null}
    {event.deadlineDate ? <KeyValueRow label={catalystDateBasis(event, "deadline")} value={catalystDateText(event, "deadline")} labelWidth={18} />
      : catalystDateWithheld(event) ? <KeyValueRow label={catalystLabel("deadline")} value={CATALYST_DATE_WITHHELD} labelWidth={18} /> : null}
    <KeyValueRow label="Observed" value={`${catalystDateText(event, "observed")} ${readerZoneLabel(parseInstant(event.observedAt))}`} labelWidth={18} />
    <KeyValueRow label="Confidence" value={`${Math.round(event.confidence * 100)}%`} labelWidth={18} />
    {facts.map((fact) => <KeyValueRow key={fact.label} label={fact.label} value={fact.value} labelWidth={18} />)}
    {event.summary && event.summary !== event.title && event.summary !== event.quote ? <Box paddingY={1}><Text fg={colors.text} wrapText width="100%">{event.summary}</Text></Box> : null}
    {event.parties.length ? <Section title="Parties" width={Math.max(20, width - 2)}>{event.parties.map((party, i) => <KeyValueRow key={`${party.name}:${i}`} label={party.role ?? "Party"} value={party.name} detail={party.ticker ? `${party.ticker} · ${party.exchange ?? ""} · ${Math.round(party.confidence * 100)}% match` : "Unlinked"} labelWidth={18} />)}</Section> : null}
    <Section title="Evidence" width={Math.max(20, width - 2)}>
      <Text fg={colors.textBright} wrapText width="100%">{event.quote ?? "No quoted passage. Open the primary document."}</Text>
      {event.quoteMatchMode ? <KeyValueRow label="Quote support" value={event.quoteMatchMode === "exact" ? "Exact passage" : "Normalized passage"} labelWidth={18} /> : null}
      <Text fg={colors.textDim} wrapText width="100%">{event.sourceUrl}</Text>
    </Section>
    {procedures.length ? <Section title="Procedure" width={Math.max(20, width - 2)}>{procedures.map((statement, i) => <Box key={i} paddingBottom={1}><Text fg={colors.text} wrapText width="100%">{statement}</Text></Box>)}</Section> : null}
    {documents.length ? <Section title="Documents" width={Math.max(20, width - 2)}>{documents.map((document) => <ActionRow key={document.url} label={document.title ?? document.label ?? "Primary document"} onPress={() => openFilingLink(document.url, { symbol: filerListing(event) })} />)}</Section> : null}
    {event.opinion ? <Section title={event.opinion.label} width={Math.max(20, width - 2)}>
      <KeyValueRow label="Expected impact" value={catalystLabel(event.opinion.direction)} detail={`${Math.round(event.opinion.confidence * 100)}% confidence`} labelWidth={18} />
      <Text fg={colors.text} wrapText width="100%">{event.opinion.rationale}</Text><Text fg={colors.textDim} wrapText width="100%">{event.opinion.quote}</Text>
    </Section> : null}
    {event.changes.length ? <Section title="Revision changes" width={Math.max(20, width - 2)}>{event.changes.map((change, i) => <Text key={`${change.field}:${i}`} fg={colors.textBright} wrapText width="100%">{formatDaysInText(catalystChangeText(change))}</Text>)}</Section> : null}
  </ScrollBox>;
}
export function CatalystEventDetail({ event, accessKey, snapshot, width, height, focused, initialTab = "evidence", openUpgrade }: {
  event: CatalystEvent; accessKey: string; snapshot?: CatalystDetail; width: number; height: number; focused: boolean; initialTab?: string; openUpgrade: () => void;
}) {
  const openFilingLink = useOpenFilingLink();
  const colors = useThemeColors();
  const [tab, setTab] = usePluginPaneState<string>(`catalyst:detail-tab:${event.id}`, initialTab);
  const [revisionId, setRevisionId] = usePluginPaneState<string | null>(`catalyst:revision:${event.id}`, null);
  const loader = useCallback(async ({ offset, force, signal }: PageRequest) => {
    const result = snapshot ? { payload: snapshot, stale: false, refreshError: null } : await loadCatalystDetail(event.id, accessKey, force, offset, signal);
    const payload = result.payload;
    return { ...result, rows: payload.history, hasMore: !snapshot && payload.access?.pro !== false && payload.historyHasMore === true,
      nextOffset: (payload.historyOffset ?? offset) + payload.history.length };
  }, [event.id, accessKey, snapshot]);
  const resource = usePagedRows(loader, { getId: (row) => row.revisionId });
  const page = resource.pages[0];
  const data = page?.payload;
  const rows = useMemo(() => data ? resource.rows : [event], [data, resource.rows, event]);
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const loadMore = useTableLoadMore(scrollRef, resource.hasMore, resource.loadMore);
  usePaneRefreshKey(resource.reload, { focused });
  const revision = rows.find((row) => row.revisionId === revisionId) ?? data?.event ?? event;
  const series = useMemo(() => enrollmentSeries(rows, colors), [rows, colors]);
  const columns = useMemo<DataTableColumn[]>(() => [{ id: "revision", label: "Rev", width: 4, align: "right" }, { id: "observed", label: "Observed (UTC)", clockLabel: "Observed", width: 17, align: "left" },
    { id: "status", label: "Status", width: width < 100 ? 15 : 20, align: "left" }, ...(event.type === "clinical" ? [{ id: "enrollment", label: "Participants", width: width < 100 ? 18 : 22, align: "right" as const }] : []),
    { id: "changes", label: "Changes", width: width < 100 ? 18 : 24, flexGrow: 1, align: "left" }], [width, event.type]);
  const link = useChartTableSelection({ rows, getId: (row) => row.revisionId, getDate: (row) => enrollmentValue(row) === null ? null : new Date(row.observedAt), selectedId: revision.revisionId, onSelect: setRevisionId, focused: focused && tab === "history", enabled: series.length > 0 });
  const { strip, rows: tabRows } = usePaneTabs({ tabs: [{ value: "evidence", label: "Evidence" }, { value: "history", label: "History" }], activeValue: tab, onSelect: setTab, focused, dense: true });
  usePaneStatusFooter({ registrationId: "catalyst-detail", loading: resource.loading || resource.loadingMore, error: resource.error?.message ?? resource.moreError?.message ?? page?.refreshError, stale: page?.stale,
    hints: [{ id: "source", key: "o", label: "pen source", onPress: () => openFilingLink(revision.sourceUrl, { symbol: filerListing(revision) }) }] });
  return <Box flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0}>
    {strip}
    {tab === "history" ? <PaneStatusBody loading={!data && resource.loading} error={!data ? resource.error?.message : null} subject="event history"><DataTableView<CatalystEvent>
      scrollRef={scrollRef} onBodyScrollActivity={loadMore} items={rows} sortColumnId={null} sortDirection="desc" columns={columns}
      rootBefore={series.length ? <ChartTableHeader width={width} height={Math.max(3, height - tabRows)} tableRows={rows.length} tableColumns={columns} chart={{ series, remoteKind: "clinical-enrollment-history", formatValue: (value) => `${value.toLocaleString("en-US")} participants`, ...link }} /> : undefined}
      rootWidth={width} rootHeight={Math.max(3, height - tabRows)} focused={focused} getItemKey={(row) => row.revisionId}
      selection={{ kind: "id", selectedId: revision.revisionId, getId: (row) => row.revisionId, onChange: setRevisionId }}
      onActivate={(row) => { setRevisionId(row.revisionId); setTab("evidence"); }}
      renderCell={(row, column) => {
        const text = column.id === "revision" ? String(row.revision) : column.id === "observed" ? catalystDateText(row, "observed") : column.id === "status" ? humanLabel(row.status) : column.id === "enrollment" ? enrollmentValue(row) === null ? MISSING_VALUE : `${enrollmentValue(row)?.toLocaleString("en-US")} ${enrollmentBasis(row)}` : row.changes.map(catalystChangeText).join("; ") || "First observed";
        // An observation drawn on the reader's clock exports its instant; the days its changes draw first export as ISO.
        return column.id === "observed" ? catalystDateCell(row, "observed") : column.id === "changes" ? daysInTextCell(text) : { text };
      }}
      bodyAfter={data?.access && data.access.lockedRows > 0 ? <UpgradeLabel text="Upgrade for complete event history" onPress={openUpgrade} role="catalyst-history-upgrade" /> : undefined}
      emptyStateTitle="History is collecting." /></PaneStatusBody>
      : <Evidence event={revision} width={width} height={Math.max(3, height - tabRows)} />}
  </Box>;
}
