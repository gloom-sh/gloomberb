import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { isAccessDenied } from "../../../../api-client/errors";
import { SignInWall, proUpgradeHints, useCloudUpgradeAction } from "../../../cloud-ui";
import { isCloudSessionRequired, useResearchCloudSession } from "../../shared/research-cloud-session";
import { useCallback, useMemo } from "react";
import { PaneStatusBody, usePaneFooter, usePaneNoticeFooter, usePaneStatusFooter, usePaneTabs } from "../../../../components";
import { usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { useAsyncResource, useAutoRefresh, usePluginAppActions, usePluginPaneState } from "../../../../public/react";
import { useSeededPaneState } from "../../shared/pane-resource";
import { usePaneInstance } from "../../../../state/app/context";
import type { PaneProps } from "../../../../types/plugin";
import { Box } from "../../../../ui";
import { getSharedRegistry } from "../../../registry";
import { GpuBoard } from "./board";
import { getCachedGpuBoard, getCachedGpuModelPreviews, GPU_NOT_AVAILABLE, gpuPreviewModels, loadGpuBoard, loadGpuModelPreviews } from "./client";
import { GpuChanges } from "./changes";
import { GpuEquities } from "./equities";
import { GpuHistory } from "./history";
import { GPU_TABS, gpuEquityModels, gpuFamilies, gpuFamily, gpuNoMatch, gpuTab } from "./model";
import { observationFooterSegment } from "../../../../components/layout/pane/footer/freshness";

export function GpuPane(props: PaneProps) {
  const scope = useCloudDisplayScope();
  return <GpuView key={scope} accessReady={scope !== null} {...props} />;
}

function GpuView({ width, height, focused, accessReady }: PaneProps & { accessReady: boolean }) {
  const session = useResearchCloudSession();
  const upgrade = useCloudUpgradeAction("gpu");
  const params = usePaneInstance()?.params;
  const [storedTab, setTab] = useSeededPaneState<string>("tab", "tab", "board");
  const tab = gpuTab(storedTab);
  const [model, setModel] = usePluginPaneState<string>("model", params?.gpuModel ?? "");
  const [selectedId, setSelectedId] = usePluginPaneState<string>("series", "");
  const resource = useAsyncResource(accessReady ? loadGpuBoard : null, { initialData: getCachedGpuBoard, clearOnError: isAccessDenied });
  const data = resource.data?.payload;
  const { createPaneFromTemplate } = usePluginAppActions();
  const locked = !!data?.access?.locked;
  const families = useMemo(() => gpuFamilies(data?.rows ?? []), [data]);
  // What was typed ("h-100", "H100 80GB SXM") reads as the GPU it names; a name that matches none stays as typed and says so.
  const activeModel = model ? gpuFamily(model, families) ?? model : "";
  const unknownModel = !!model && !families.includes(activeModel);
  // The free board is one GPU's three rows; another GPU's free preview stands in for the rows it leaves out.
  const previewKey = useMemo(() => data && !unknownModel ? gpuPreviewModels(data, tab === "equities" ? gpuEquityModels(activeModel || "H100")
    : tab === "changes" ? [] : tab === "history" || tab === "availability" ? [activeModel || "H100"] : [activeModel]).join("\n") : "", [data, unknownModel, tab, activeModel]);
  const previewLoader = useCallback((force: boolean) => loadGpuModelPreviews(previewKey.split("\n"), force), [previewKey]);
  const preview = useAsyncResource(previewKey ? previewLoader : null, {
    initialData: () => getCachedGpuModelPreviews(previewKey.split("\n")), clearOnError: isAccessDenied,
  });
  const rows = useMemo(() => data ? [...data.rows, ...(previewKey ? preview.data?.rows ?? [] : [])] : [], [data, previewKey, preview.data]);
  const models = useMemo(() => locked ? [...families].sort() : [...new Set(rows.map((row) => row.gpuModel))].sort(), [locked, families, rows]);
  // A failed preview is the footer's error; the body does not repeat it.
  const emptyTitle = unknownModel ? gpuNoMatch(model, families)
    : preview.error ? `No ${activeModel} rental prices to show.` : `No ${activeModel} rental prices have been observed yet.`;
  useAutoRefresh(resource.updatedAt, resource.load);
  useAutoRefresh(preview.updatedAt, preview.load);
  usePaneRefreshKey(() => { resource.reload(); preview.reload(); }, { focused: focused && (tab === "board" || !data || (tab === "availability" && locked)) });
  const signIn = !data && (session.needsVerification || isCloudSessionRequired(resource.error));
  const notAvailable = !data && resource.error === GPU_NOT_AVAILABLE;
  usePaneStatusFooter({ registrationId: "gpu", loading: resource.loading || preview.loading, error: notAvailable || signIn ? null : resource.error ?? preview.error,
    stale: !!data && (data.stale || resource.data?.stale), info: [observationFooterSegment(data?.asOf)].filter((segment) => segment !== null) });
  usePaneNoticeFooter({ registrationId: "gpu:notices", focused,
    notices: [...(data?.gaps ?? []), ...(resource.data?.refreshError ? [resource.data.refreshError] : [])] });
  usePaneFooter("gpu:actions", () => ({ info: data?.access?.preview ? [{ id: "preview", parts: [{ text: "Free preview", tone: "muted" }] }] : [],
    hints: [
      ...proUpgradeHints(data?.access?.locked, upgrade, { title: "Unlock full GPU history with Pro" }),
      ...(getSharedRegistry()?.paneTemplates.has("buildout-pane")
        ? [{ id: "buildout", key: "t", label: "BO", title: "Open TheBuildout", onPress: () => createPaneFromTemplate("buildout-pane") }]
        : []),
    ] }), [createPaneFromTemplate, data?.access, upgrade]);
  const { strip, rows: tabRows } = usePaneTabs(!signIn ? { tabs: [...GPU_TABS], activeValue: tab, onSelect: setTab, focused, dense: true } : null);
  // Another GPU's free preview waits in the table under the GPU filter, so picking a model never takes the filter away.
  const pending = !!previewKey && preview.loading && !preview.data;
  const body = { width, height: Math.max(3, height - tabRows), focused, pending };
  const reloadBoard = useCallback(() => { resource.reload(); preview.reload(); }, [resource.reload, preview.reload]);
  if (signIn) return <SignInWall placement="gpu" width={width} height={height} action="browse GPU rental prices" needsVerification={session.needsVerification} />;
  return <Box width={width} height={height} flexDirection="column">
    {strip}
    <PaneStatusBody loading={resource.loading && !data} error={!data && !notAvailable ? resource.error : null}
      empty={notAvailable} emptyTitle={GPU_NOT_AVAILABLE} subject="GPU rental prices">
      {data ? tab === "board" ? <GpuBoard rows={rows} settles={data.settles} models={models} asOf={data.asOf} model={activeModel} setModel={setModel} selectedId={selectedId} emptyTitle={emptyTitle}
        select={(row, open) => { setSelectedId(row.id); if (open) setTab("history"); }} {...body} />
        : tab === "availability" && locked ? <PaneStatusBody empty emptyTitle="Hourly availability and forecast scores are available with Pro." />
        : tab === "history" || tab === "availability" ? <GpuHistory key={tab} availability={tab === "availability"} rows={rows} models={models} model={unknownModel ? "" : activeModel} setModel={setModel} selectedId={selectedId} onSelect={setSelectedId} reloadBoard={reloadBoard} {...body} />
          : tab === "changes" ? <GpuChanges models={models} model={unknownModel ? "" : activeModel} setModel={setModel} reloadBoard={reloadBoard} {...body} />
            : <GpuEquities board={rows} models={models} locked={locked} model={unknownModel ? "" : activeModel} setModel={setModel} reloadBoard={reloadBoard} {...body} /> : null}
    </PaneStatusBody>
  </Box>;
}
