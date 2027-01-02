import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAccessDenied } from "../../../../api-client/errors";
import { DEFAULT_GRAPH_OPTIONS, type GraphOptions, type GraphPath, type GraphPayload } from "../../../../api-client/supply-chain-graph";
import type { SupplyEntity } from "../../../../api-client/supply-chain";
import { ActionRow, Badge, Button, ButtonActionScope, DataTableView, DetailScrollBody, EmptyState, KeyValueRow, Notice, NumberField, PageStackView, PaneStatusBody, QueryBar, StatGrid, TextField, usePaneNoticeFooter, usePaneStatusFooter, type DataTableColumn, type PaneHint, type QueryBarFilter, type StatItem } from "../../../../components";
import { chromeBarRows } from "../../../../components/layout/pane/sizing";
import { usePaneResource } from "../../shared/pane-resource";
import { countOf } from "../../shared/free-preview";
import { RatioBar } from "../../../../components/ui/ratio-bar";
import { useInputCapture, usePaneInstance, usePaneSettingValue, usePluginAppActions, usePluginPaneState, useShortcut } from "../../../../public/react";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, ScrollBox, Text, TextAttributes, useUiCapabilities, type ScrollBoxRenderable } from "../../../../ui";
import { SignInWall, proUpgradeHints, UpgradeLabel } from "../../../cloud-ui";
import { useOpenDescription } from "../../shared/open-description";
import { useOpenFilingLink } from "../../shared/open-filing";
import { isCloudSessionRequired, useResearchCloudSession } from "../../shared/research-cloud-session";
import { cachedGraph, graphOptions, loadGraph, validateGraph } from "./graph-client";
import { entityKey, entityLabel, entityTicker, exposureLabel, graphDisclosureDates, hasSupplyNetwork, pathLabel, relatedPartyLink, supplyDisplayName } from "./graph-model";
import { SupplyGraph } from "./graph";
import { graphEvidenceRow } from "./graph-evidence";
import { disclosedValue, dollars, nativeValue, periodText, relationshipLabel, ROLE_COLORS, roleLabel, shareParts } from "./model";
import { SupplySources, SupplyVerification } from "./row-evidence";
import { evidenceDate, evidenceLabel, isUnconfirmed, trustTier } from "./trust";
import { scrollByLines } from "../../../../state/pane-scroll-registry";
import { isPlainKey } from "../../../../utils/keyboard";
import { DATE_FIELD_EXAMPLES } from "../../../../utils/calendar-date";
import { MISSING_VALUE, displayWidth } from "../../../../utils/format";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { logFailure } from "../../../../utils/log-failure";
import { footerDate, timestampFooterSegment } from "../../../../components/layout/pane/footer/freshness";
import { errorMessage } from "../../../../utils/errors";

const PREVIEW_OPTIONS: GraphOptions = { ...DEFAULT_GRAPH_OPTIONS, depth: 1, limit: 3 };
const PATH_COLUMNS: DataTableColumn[] = [{ id: "route", label: "Route", width: 40, align: "left" }, { id: "relationships", label: "Relationships", width: 22, align: "left" }, { id: "hops", label: "Hops", width: 6, align: "right" }, { id: "score", label: "Score", width: 9, align: "right" }, { id: "confidence", label: "Confidence", width: 12, align: "right" }, { id: "exposure", label: "Exposure", width: 35, align: "left" }];
const SOURCE_LABELS = { xbrl: "Structured filing", filing_text: "Filing text", press_release: "Company release", call: "Earnings call", news: "News", web: "Website", import: "Imported record" };
const TIER_LABELS = { structured: "Structured", primary: "Primary", secondary: "Secondary", imported: "Imported" };

function GraphInputs({ options, focused, width, onSave, onCancel }: { options: GraphOptions; focused: boolean; width: number; onSave: (options: GraphOptions) => void; onCancel: () => void }) {
  const [fields, setFields] = useState({ minPct: String(options.minPct), minConfidence: String(options.minConfidence), limit: String(options.limit), asOf: options.asOf ?? "" });
  const keys = ["minPct", "minConfidence", "limit", "asOf"] as const;
  const [active, setActive] = useState<(typeof keys)[number]>("minPct"), [error, setError] = useState<string | null>(null);
  useInputCapture(focused);
  const submit = () => {
    try { onSave(graphOptions({ ...options, roles: options.roles.join(","), sources: options.sources.join(","), tiers: options.tiers.join(","), ...fields })); }
    catch (err) { setError(errorMessage(err)); }
  };
  useShortcut(event => {
    if (event.name === "tab") { event.preventDefault(); event.stopPropagation(); setActive(old => keys[(keys.indexOf(old) + (event.shift ? -1 : 1) + keys.length) % keys.length]!); }
    else if (event.name === "escape") { event.preventDefault(); event.stopPropagation(); onCancel(); }
  }, { enabled: focused, phase: "before", allowEditable: true, scope: "supply-graph-inputs" });
  const labels = { minPct: "Minimum disclosed percentage (0–100)", minConfidence: "Minimum confidence (0–1)", limit: "Maximum paths / companies per section (1–50)", asOf: "Filing cutoff (blank for latest)" };
  return <ScrollBox scrollY flexGrow={1} flexBasis={0} minHeight={0}><Box flexDirection="column" gap={1} paddingX={1}>
    {keys.map(key => {
      const props = { label: labels[key], value: fields[key], width: Math.min(width - 2, 47), focused: focused && active === key,
        placeholder: key === "asOf" ? DATE_FIELD_EXAMPLES : undefined,
        onMouseDown: () => setActive(key), onChange: (value: string) => setFields(old => ({ ...old, [key]: value })), onSubmit: submit };
      return key === "asOf" ? <TextField key={key} {...props} /> : <NumberField key={key} {...props} allowDecimal={key !== "limit"} />;
    })}
    {error ? <Notice tone="warning">{error}</Notice> : null}
    <Box flexDirection="row" gap={2}><Button label="Apply filters" variant="primary" onPress={submit} /><Button label="Cancel" variant="secondary" onPress={onCancel} /></Box>
  </Box></ScrollBox>;
}
function PathEvidence({ data, path, width, focused, onRecenter }: { data: GraphPayload; path: GraphPath; width: number; focused: boolean; onRecenter: (entity: SupplyEntity) => void }) {
  const colors = useThemeColors(), openFilingLink = useOpenFilingLink();
  const desktop = !!useUiCapabilities().nativePaneChrome;
  const scrollRef = useRef<ScrollBoxRenderable>(null);
  useShortcut(event => {
    const delta = isPlainKey(event, "j", "down") ? 1 : isPlainKey(event, "k", "up") ? -1 : 0;
    if (focused && delta && scrollRef.current) { event.preventDefault(); event.stopPropagation(); scrollByLines(scrollRef.current, delta); }
  });
  const figures: StatItem[] = [
    { id: "score", label: "Path score", value: path.score.toFixed(4) },
    { id: "confidence", label: "Confidence", value: `${Math.round(path.confidence * 100)}%` },
    { id: "exposure", label: "Exposure", value: exposureLabel(path, data), detail: path.exposure ? periodText(path.exposure) : undefined, wide: true },
  ];
  const company = (entity: SupplyEntity) => desktop && entity.ticker ? <Badge label={entityTicker(entity)!} tone="accent" />
    : <Text fg={entity.aggregate || entity.anonymous ? colors.textDim : colors.textBright} attributes={TextAttributes.BOLD}>{entityLabel(entity)}</Text>;
  return <DetailScrollBody ref={scrollRef} resetScrollKey={path.id}><ButtonActionScope>
    <StatGrid items={figures} width={Math.max(1, width - 2)} />
    {path.linkIds.map((id, index) => {
      const link = data.links.find(item => item.id === id)!;
      const from = data.nodes.find(node => node.id === path.nodeIds[index])!, to = data.nodes.find(node => node.id === path.nodeIds[index + 1])!;
      const upstream = path.id.startsWith("upstream|");
      return <Box key={id} flexDirection="column" paddingTop={1}>
        <Box flexDirection="row" height={1} gap={1} overflow="hidden">
          <Text fg={colors.textDim}>{`${index + 1}H`}</Text>
          {company(upstream ? to : from)}<Text fg={colors.textMuted}>→</Text>{company(upstream ? from : to)}
        </Box>
        {link.evidence.map(evidence => {
          const row = graphEvidenceRow(evidence);
          const share = shareParts(row, undefined, { includeReporter: true });
          const native = nativeValue(row);
          return <Box key={evidence.id} flexDirection="column" paddingBottom={1}>
            <Box flexDirection="row" gap={1}><Badge tone={isUnconfirmed(row) ? "neutral" : "accent"} label={evidenceLabel(row)} />
              {row.leadStatus === "verified" ? <Badge tone="positive" label="Verified" /> : null}</Box>
            <KeyValueRow label="Disclosure" value={`${supplyDisplayName(evidence.reporter.name)} · ${relationshipLabel(row)}`} color={ROLE_COLORS[evidence.role]} labelWidth={20} />
            <KeyValueRow label="Evidence class" value={`${TIER_LABELS[evidence.tier]} · ${SOURCE_LABELS[evidence.sourceKind]}`} detail={`${Math.round(evidence.confidence * 100)}% confidence`} labelWidth={20} />
            <KeyValueRow label="Period" value={periodText(row)} detail={trustTier(row) === 1 ? `filed ${row.filedDate ?? MISSING_VALUE}` : `published ${evidenceDate(row)}`} labelWidth={20} />
            {row.entityScope === "group" && !row.counterparty.aggregate ? <KeyValueRow label="Metric scope" value="Corporate group" labelWidth={20} /> : null}
            <SupplyVerification row={row} />
            {share ? <>
              <Box flexDirection="row" gap={1}>
                <KeyValueRow label="Disclosed share" value={share.value} color={ROLE_COLORS[evidence.role]} labelWidth={20} />
                <RatioBar ratio={row.pctOfRevenue! / 100} width={8} color={ROLE_COLORS[evidence.role]} track />
              </Box>
              <KeyValueRow label="Share basis" value={share.basis} labelWidth={20} />
            </> : null}
            {native || row.usd !== null ? <KeyValueRow label="Disclosed value" value={disclosedValue(row)} labelWidth={20} /> : null}
            {native && row.usd !== null ? <KeyValueRow label="USD amount" value={dollars(row)} labelWidth={20} /> : null}
            {/* A filing opens in the SEC pane under its reporting company's listing; any other source in the browser. */}
            <SupplySources row={row} width={width} sourceButtons onOpenSource={url => openFilingLink(url, { symbol: row.reportingEntity.ticker ? entityKey(row.reportingEntity) : null,
              accession: url === row.filingUrl ? row.accession : null })} />
          </Box>;
        })}
        <ActionRow label={data.access === "preview" ? `Explore ${entityLabel(to)} with Pro` : `Recenter on ${entityLabel(to)}`} onPress={() => onRecenter(to)} />
      </Box>;
    })}
  </ButtonActionScope></DetailScrollBody>;
}
export function SupplyGraphPane({ symbol, tab, width, height, focused, preview, openUpgrade, onSparse }: {
  symbol: string; tab: "graph" | "path"; width: number; height: number; focused: boolean;
  preview: boolean; openUpgrade: () => void; onSparse?: () => void;
}) {
  const colors = useThemeColors(), desktop = !!useUiCapabilities().nativePaneChrome;
  const instance = usePaneInstance(), session = useResearchCloudSession();
  const { accessKey } = session;
  const initialOptions = useMemo(() => { try { return graphOptions(instance?.settings ?? {}); } catch { return DEFAULT_GRAPH_OPTIONS; } }, []);
  const [snapshotSetting] = usePaneSettingValue<GraphPayload | null>("graphSnapshot", null);
  const [savedOptions, setOptions] = usePluginPaneState<GraphOptions>("supply:graph-options", initialOptions);
  const [savedFocus, setFocus] = usePluginPaneState(`supply:graph-focus:${symbol}`, symbol);
  const [savedTarget, setTarget] = usePluginPaneState(`supply:graph-target:${symbol}`, String(instance?.settings?.to ?? ""));
  // Preserve a subscriber's saved view, but never replay paths, entity IDs or past cutoffs after sign-out.
  const options = preview ? PREVIEW_OPTIONS : savedOptions;
  const focus = preview ? symbol : savedFocus;
  const target = preview ? "" : savedTarget;
  const [targetDraft, setTargetDraft] = useState(target), [targetActive, setTargetActive] = useState(false);
  const [selectedId, setSelected] = usePluginPaneState<string | null>(`supply:graph-selected:${symbol}`, null);
  const [selectedPathId, setSelectedPath] = usePluginPaneState<string | null>(`supply:path-selected:${symbol}`, null);
  const [openId, setOpen] = usePluginPaneState<string | null>(`supply:path-evidence:${symbol}`, null);
  const [collapsed, setCollapsed] = usePluginPaneState<string[]>(`supply:collapsed:${symbol}`, []);
  const [visibleLinks, setVisibleLinks] = useState<string[]>([]);
  const [inputsOpen, setInputsOpen] = useState(false);
  const snapshot = useMemo(() => { try { return snapshotSetting ? validateGraph(snapshotSetting, options.asOf) : null; } catch (error) { return logFailure("supply-chain.graph-pane", "Validate supply chain graph snapshot failed", null)(error); } }, [snapshotSetting, options.asOf]);
  const loader = useCallback((force: boolean) => snapshot ? Promise.resolve({ payload: snapshot, stale: false, refreshError: null }) : loadGraph(focus, target, options, accessKey, force), [focus, target, options, accessKey, snapshot]);
  const resource = usePaneResource(tab === "path" && !target ? null : loader, { focused: focused && !inputsOpen && !targetActive, initialData: () => cachedGraph(focus, target, options, accessKey), clearOnError: isAccessDenied });
  const data = resource.data?.payload ?? null;
  // A filter or recenter after the first read must never switch the user's tab.
  const checkedOpening = useRef(false);
  useEffect(() => {
    if (!onSparse || checkedOpening.current || resource.loading || !data) return;
    checkedOpening.current = true;
    if (!target && focus === symbol && !hasSupplyNetwork(data)) onSparse();
  }, [data, resource.loading, target, focus, symbol, onSparse]);
  const [sort, setSort] = usePluginPaneState("supply:path-sort", { column: "score", direction: "desc" as "asc" | "desc" });
  const paths = useMemo(() => data ? data.paths.length ? data.paths : [...data.upstream, ...data.downstream, ...data.related].map(row => options.ranking === "shortest" ? row.shortestPath : row.bestPath) : [], [data, options.ranking]);
  const sortedPaths = useMemo(() => [...paths].sort((a, b) => {
    const value = (path: GraphPath): number | string => sort.column === "route" && data ? pathLabel(path, data) : sort.column === "relationships" && data ? path.linkIds.map(id => data.links.find(link => link.id === id)?.relationship ?? "").sort().join(" ") : sort.column === "hops" ? path.hops : sort.column === "confidence" ? path.confidence : sort.column === "exposure" ? path.exposure?.pct ?? -1 : path.score;
    const aValue = value(a), bValue = value(b);
    return (typeof aValue === "string" && typeof bValue === "string" ? aValue.localeCompare(bValue) : Number(aValue) - Number(bValue)) * (sort.direction === "asc" ? 1 : -1);
  }), [paths, data, sort]);
  const initialPath = paths[Math.max(0, Number(instance?.settings?.route ?? 1) - 1)] ?? paths[0] ?? null;
  const selectedPath = paths.find(path => path.id === selectedPathId) ?? paths.find(path => path.nodeIds.at(-1) === selectedId) ?? (target ? initialPath : null) ?? null;
  const selected = (tab === "path" ? null : data?.nodes.find(node => node.id === selectedId)) ?? (selectedPath ? data?.nodes.find(node => node.id === selectedPath.nodeIds.at(-1)) : null) ?? null;
  const openPath = preview || data?.access === "preview" ? null : paths.find(path => path.id === openId) ?? (instance?.settings?.evidence && openId !== "closed" ? initialPath : null) ?? null;
  const { createPaneFromTemplate } = usePluginAppActions(), openDescription = useOpenDescription();
  const recenter = (entity: SupplyEntity) => { if (preview) return openUpgrade(); setFocus(entityKey(entity)); setTarget(""); setTargetDraft(""); setSelected(null); setSelectedPath(null); setOpen(null); setCollapsed([]); };
  const applyTarget = (value: string) => { if (preview) return openUpgrade(); setTarget(value.trim()); setTargetDraft(value.trim()); setSelected(null); setSelectedPath(null); setOpen(null); setTargetActive(false); };
  const selectNode = (id: string) => { setSelected(id); setSelectedPath(null); };
  const details = () => {
    if (preview || data?.access === "preview") return openUpgrade();
    if (selectedPath) setOpen(selectedPath.id);
  };
  const activate = (entity: SupplyEntity) => {
    if (!preview && data?.access !== "preview") return recenter(entity);
    if (entity.id !== data?.entity?.id) openUpgrade();
  };
  const hints: PaneHint[] = inputsOpen ? [] : [
    ...(!preview && !openPath ? [{ id: "inputs", key: "i", label: "nputs", onPress: () => setInputsOpen(true) }] : []),
    ...(selectedPath && !openPath ? [{ id: "evidence", key: "e", label: preview ? "vidence · Pro" : "vidence", onPress: details }] : []),
    ...(!preview && tab === "graph" && !openPath && selected && selected.id !== data?.entity?.id ? [{ id: "target", key: "p", label: "aths to target", onPress: () => applyTarget(entityKey(selected)) },
      { id: "collapse", key: "c", label: collapsed.includes(selected.id) ? "expand" : "ollapse", title: collapsed.includes(selected.id) ? "Expand" : "Collapse", onPress: () => setCollapsed(old => old.includes(selected.id) ? old.filter(id => id !== selected.id) : [...old, selected.id]) }] : []),
    ...(!openPath && selected?.ticker ? [
      { id: "description", key: "d", label: "es", words: "overview", onPress: () => openDescription(entityKey(selected)) },
      { id: "financials", key: "f", label: "a", words: "financials", onPress: () => createPaneFromTemplate("financial-analysis-pane", { symbol: entityKey(selected) }) },
      { id: "chart", key: "g", label: "raph", onPress: () => createPaneFromTemplate("chart-composer-pane", { arg: entityKey(selected) }) },
    ] : []),
    ...(!openPath && (focus !== symbol || target) ? [{ id: "home", key: "z", label: "reset focus", title: "Reset Focus", onPress: () => { setFocus(symbol); applyTarget(""); setCollapsed([]); setSelected(null); } }] : []),
    ...proUpgradeHints(data?.access === "preview", openUpgrade),
  ];
  const shownLinks = new Set(openPath ? openPath.linkIds : tab === "graph" ? visibleLinks : paths.flatMap(path => path.linkIds));
  const filedThrough = data ? graphDisclosureDates(data.links.filter(link => shownLinks.has(link.id))).latest : null;
  usePaneStatusFooter({ registrationId: "supply-graph", loading: resource.loading, error: data ? resource.error : null, stale: resource.data?.stale, hints,
    // The point in time asked for, whatever its day; the filings' and the coverage's dates only when they are not today's.
    info: [data?.options.asOf ? { id: "known-by", parts: [{ text: `known by ${footerDate(data.options.asOf)?.day ?? data.options.asOf}`, tone: "muted" as const }] } : null,
      timestampFooterSegment("filed", "filed through", filedThrough),
      timestampFooterSegment("graph-through", "focus coverage to", data?.asOf)].filter(entry => entry !== null) });
  usePaneNoticeFooter({ registrationId: "supply-graph:notices", focused, states: [resource.data?.refreshError], prompt: data?.access === "preview" ? [`Pro preview · depth ${data.options.depth}`, "Pro preview"] : undefined, notices: [...(resource.data?.refreshError ? [resource.data.refreshError] : []),
    ...(data && !preview && !data.search.complete ? [`Search limited: ${data.search.reasons.join(", ").replaceAll("_", " ")}. Narrow filters or reduce depth to inspect more routes.`] : []),
    ...(data?.access === "preview" ? ["Free shows up to three direct relationships. Pro includes the sources."] : []),
    // A cutoff the server did not read (the free preview always reads the latest snapshot) is said, never drawn as that day's.
    ...(data && savedOptions.asOf && data.options.asOf !== savedOptions.asOf ? ["Filing cutoff needs Gloom Pro. Showing the latest disclosures."] : [])] });
  useRemoteUiNode({ role: "chart-data", label: "Rendered supply chain graph", getMetadata: () => ({ kind: "supply-chain", version: 1, complete: !!data, ready: !!data, plottedValueCount: tab === "graph" ? visibleLinks.length : paths.length, payload: data, tab, evidenceOpen: !!openPath, evidenceId: openPath?.id ?? null, rowIds: tab === "graph" ? visibleLinks : paths.map(path => path.id) }) });
  const filters: QueryBarFilter[] = [
    { id: "target", kind: "text", label: "To", value: targetDraft, placeholder: "Ticker or id:123", onChange: setTargetDraft, onSubmit: applyTarget, focused, active: targetActive, onActiveChange: setTargetActive, width: 16 },
    { id: "depth", label: "Hops", value: String(options.depth), options: [1, 2, 3, 4].map(value => ({ value: String(value), label: String(value) })), onChange: value => setOptions(old => ({ ...old, depth: Number(value) })) },
    { id: "direction", label: "Direction", value: options.direction, options: [{ value: "both", label: "Both" }, { value: "upstream", label: "Upstream" }, { value: "downstream", label: "Downstream" }], onChange: value => setOptions(old => ({ ...old, direction: value })) },
    { id: "roles", kind: "multi", label: "Roles", values: options.roles, options: ["supplier", "customer", "partner", "competitor", "investee"].map(value => ({ value, label: value[0]!.toUpperCase() + value.slice(1) })), onChange: values => setOptions(old => ({ ...old, roles: values as GraphOptions["roles"] })) },
    { id: "tiers", kind: "multi", label: "Evidence class", values: options.tiers, options: Object.entries(TIER_LABELS).map(([value, label]) => ({ value, label })), onChange: values => setOptions(old => ({ ...old, tiers: values as GraphOptions["tiers"] })) },
    { id: "sources", kind: "multi", label: "Evidence", values: options.sources, options: Object.entries(SOURCE_LABELS).map(([value, label]) => ({ value, label })), onChange: values => setOptions(old => ({ ...old, sources: values as GraphOptions["sources"] })) },
  ];
  const counts = data?.hiddenConnections;
  const hidden = counts ? counts.suppliers + counts.customers + counts.other : 0;
  const shown = data?.links.length ?? 0;
  const summary = hidden ? shown ? `${shown} of ${countOf(shown + hidden, "connection")}` : `${countOf(hidden, "connection")} · Pro`
    : shown ? "Sources · Pro" : undefined;
  const upgradeText = hidden
    ? `Unlock ${countOf(hidden, shown ? "more connection" : "connection")} and sources`
    : "Unlock the full network and sources";
  const query = preview ? <QueryBar width={width} filters={[{
    id: "depth", label: "Hops", inline: true, value: "1",
    options: [{ value: "1", label: "1" }, { value: "more", label: "2–4 · Pro" }],
    onChange: value => { if (value !== "1") openUpgrade(); },
  }]} meta={summary} />
    : <QueryBar width={width} filters={filters} view={{ value: options.ranking, options: [{ value: "score", label: "Top score" }, { value: "shortest", label: "Shortest" }], onChange: value => setOptions(old => ({ ...old, ranking: value })) }} />;
  if (!data && isCloudSessionRequired(resource.error)) return <SignInWall placement="supply-chain-signin" action="explore supply chain paths" needsVerification={session.needsVerification} />;
  const detailOpen = inputsOpen || !!openPath;
  return <PageStackView focused={focused && !targetActive} detailOpen={detailOpen} onBack={() => { setOpen("closed"); setInputsOpen(false); }} detailTitle={inputsOpen ? "Graph filters" : openPath && data ? pathLabel(openPath, data) : undefined}
    detailContent={inputsOpen ? <GraphInputs options={options} focused={focused} width={width} onSave={value => { setOptions(value); setInputsOpen(false); }} onCancel={() => setInputsOpen(false)} /> : openPath && data ? <PathEvidence data={data} path={openPath} width={width} focused={focused} onRecenter={recenter} /> : null}
    rootContent={<Box width={width} height={height} flexDirection="column">{query}
      {tab === "path" && !target ? <EmptyState title="Choose a target company." hint="Enter a ticker or entity ID in To." /> : <PaneStatusBody loading={!data && resource.loading} error={!data ? resource.error : null} empty={!!data && !data.links.length} emptyTitle={data?.access === "preview" && data.truncated ? "These relationships require Gloom Pro." : target ? "No disclosed route within these filters." : "No disclosed relationships within these filters."} subject="supply chain graph">
        {data ? tab === "graph" ? <SupplyGraph data={data} width={width} height={Math.max(4, height - chromeBarRows(desktop) - (data.access === "preview" ? 1 : 0))} focused={focused && !targetActive && !detailOpen} selectedId={selectedId} selectedPath={selectedPath} collapsed={collapsed} onSelect={selectNode} onActivate={activate} onUpgrade={openUpgrade} onVisible={setVisibleLinks} />
          : <DataTableView<GraphPath> columns={PATH_COLUMNS} items={sortedPaths} sortColumnId={sort.column} sortDirection={sort.direction} onHeaderClick={column => setSort(old => ({ column, direction: old.column === column && old.direction === "desc" ? "asc" : "desc" }))} emptyStateTitle="No disclosed route within these filters." getItemKey={path => path.id} focused={focused && !targetActive && !detailOpen} rootWidth={width} rootHeight={height - chromeBarRows(desktop) - (data.access === "preview" ? 1 : 0)}
            selection={{ kind: "id", selectedId: selectedPath?.id ?? paths[0]?.id ?? null, getId: path => path.id, onChange: id => setSelectedPath(id) }} onActivate={path => setOpen(path.id)}
            renderCell={(path, column, _index, state) => {
              const ink = state.selected ? colors.selectedText : colors.textBright;
              if (column.id === "route") {
                const text = pathLabel(path, data);
                const route = path.nodeIds.map(id => data.nodes.find(node => node.id === id)).filter((node): node is SupplyEntity => !!node);
                const cells = route.reduce((total, node) => total + displayWidth(entityLabel(node)) + (node.ticker ? 2 : 0), 0) + Math.max(0, route.length - 1) * 3;
                return { text, content: desktop && route.length === path.nodeIds.length && cells <= column.width ? <Box flexDirection="row" height={1} gap={1} overflow="hidden">
                  {route.flatMap((node, index) => [
                    index ? <Text key={`arrow:${index}`} fg={state.selected ? colors.selectedText : colors.textMuted}>→</Text> : null,
                    node.ticker ? <Badge key={node.id} label={entityTicker(node)!} tone="accent" color={state.selected ? colors.selectedText : undefined} />
                      : <Text key={node.id} fg={state.selected ? colors.selectedText : node.aggregate || node.anonymous ? colors.textDim : ink}>{supplyDisplayName(node.name)}</Text>,
                  ])}
                </Box> : undefined };
              }
              if (column.id === "relationships") {
                // A related-party trade reads as one: its counterparty is the company's parent, group or a sister company.
                const relationships = [...new Set(path.linkIds.map(id => { const link = data.links.find(entry => entry.id === id)!; return relatedPartyLink(link) ? "related" : link.relationship; }))];
                const label = (relationship: typeof relationships[number]) => relationship === "commerce" ? "Trade" : relationship === "related" ? "Related-party trade" : roleLabel(relationship);
                return { text: relationships.map(label).join(" / "), content: <Box flexDirection="row" height={1} gap={1} overflow="hidden">
                  {relationships.map(relationship => {
                    const color = relationship === "commerce" || relationship === "related" ? colors.textMuted : ROLE_COLORS[relationship];
                    return <Box key={relationship} flexDirection="row" gap={1} flexShrink={0}>
                      {desktop ? <Box width={1} height={1} alignItems="center" justifyContent="center"><Box style={{ width: 6, height: 6, borderRadius: "50%", backgroundColor: color }} /></Box>
                        : <Text fg={color}>●</Text>}
                      <Text fg={state.selected ? colors.selectedText : color}>{label(relationship)}</Text>
                    </Box>;
                  })}
                </Box> };
              }
              return { text: column.id === "hops" ? String(path.hops) : column.id === "score" ? path.score.toFixed(4) : column.id === "confidence" ? `${Math.round(path.confidence * 100)}%` : exposureLabel(path, data) };
            }} showHorizontalScrollbar selectedTextOverridesCellColor resetScrollKey={`${focus}:${target}:${JSON.stringify(options)}`} /> : null}
      </PaneStatusBody>}
      {data?.access === "preview" && (data.links.length > 0 || data.truncated) ? <UpgradeLabel text={upgradeText} onPress={openUpgrade} role="supply-upgrade" /> : null}
    </Box>} />;
}
