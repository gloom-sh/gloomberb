import { logFailure } from "../../../../utils/log-failure";
import { useBusinessFallback } from "../ticker-detail/business-coverage";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, useUiCapabilities } from "../../../../ui";
import {
  usePaneSettingValue,
  usePluginPaneState,
} from "../../../../public/react";
import {
  DataTableView,
  EmptyState,
  PaneFooterScope,
  PaneStatusBody,
  Popover,
  QueryBar,
  type DataTableCell,
  type DataTableColumn,
} from "../../../../components";
import type {
  RevenueBreakdownRow,
  RevenueBreakdownView,
} from "../../../../api-client/revenue-breakdown";
import { blendHex, priceColor } from "../../../../theme/colors";
import { useThemeColors } from "../../../../theme/theme-context";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import type { PaneProps, TickerResearchTabProps } from "../../../../types/plugin";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import { useAppSelector } from "../../../../state/app/context";
import { newestPeriodOnRight } from "../../../../utils/period-columns";
import { usePaneResource } from "../../shared/pane-resource";
import { proUpgradeHints, useCloudUpgradeAction, Blurred, LockedOverlay, UpgradeLabel } from "../../../cloud-ui";
import { useOpenFilingLink } from "../../shared/open-filing";
import { usePaneStatusLinkFooter } from "../../../../components/layout/pane/status-footer";
import { usePlanAccess } from "../../../../api-client/plan-access";
import { useResearchCloudSession } from "../../shared/research-cloud-session";
import { listingIdentity, useIssuerListing } from "../../shared/ticker-request";
import { MixBar, QuarterBars, type BarHover } from "./bars";
import {
  cachedRevenueBreakdown,
  loadRevenueBreakdown,
  NO_BREAKDOWN,
  NO_BREAKDOWN_YET,
  REVENUE_VIEWS,
} from "./client";
import {
  barLevels,
  filingPageUrl,
  growthPercent,
  mixLevels,
  NO_BREAKDOWN_STATE,
  nextRevenueSort,
  REVENUE_MODES,
  reportedPeriods,
  reportedSpan,
  revenueAmount,
  revenueColumns,
  revenuePeriodLabeler,
  sharedMaximum,
  sharePercent,
  sortRevenueRows,
  VIEW_NOUNS,
  type RevenueMode,
  type RevenueSort,
} from "./model";

export const REVENUE_BREAKDOWN_PANE_ID = "revenue-breakdown";

/** Placeholder rows drawn under a preview, whatever the number withheld. */
const MAX_LOCKED_ROWS = 2;
const MIX_FIRST = ["mix"] as const;

type Item =
  | { kind: "row"; row: RevenueBreakdownRow }
  | { kind: "locked"; index: number; label: boolean };

/** Stable pseudo-random bar heights for the placeholder rows. */
function placeholderLevels(count: number, seed: number): number[] {
  return Array.from({ length: count }, (_, index) => {
    const x = Math.sin((index + 1) * 12.9898 + seed * 78.233) * 43758.5453;
    return 0.25 + 0.7 * (x - Math.floor(x));
  });
}

function RevenueBreakdownView({ width, height, focused }: { width: number; height: number; focused: boolean }) {
  const colors = useThemeColors();
  const openFilingLink = useOpenFilingLink();
  const isDesktopWeb = useUiCapabilities().nativePaneChrome === true;
  const { ticker, symbol: boundSymbol } = usePaneTickerIdentity();
  const session = useResearchCloudSession();
  const access = usePlanAccess();
  const pro = access.hasProAccess;
  const upgrade = useCloudUpgradeAction("seg");
  const openUpgrade = useCallback(() => {
    void upgrade().catch(logFailure("revenue-breakdown", "Open upgrade failed"));
  }, [upgrade]);
  const identity = listingIdentity(boundSymbol, ticker?.metadata.exchange ?? "");
  const symbol = identity?.symbol ?? null;
  const { name } = useIssuerListing(ticker);
  const exchange = identity?.exchange ?? "";
  const listing = useMemo(() => ({ exchange, name }), [exchange, name]);
  const [requestedView, setView] = usePaneSettingValue<RevenueBreakdownView>("view", "product");
  const [mode, setMode] = usePluginPaneState<RevenueMode>("revenue:mode", "trend");
  const [sort, setSort] = usePluginPaneState<RevenueSort>("revenue:sort", { column: "revenue", direction: "desc" });
  const view = pro && REVENUE_VIEWS.includes(requestedView) ? requestedView : "product";
  // The quarters already run oldest to newest; with the newest period on the right everywhere (`newestPeriod`), the
  // table opens on them as FA does. Reported periods are a column each, so they always open on the newest.
  const newestRight = useAppSelector((state) => newestPeriodOnRight(state.config));

  const loader = useCallback(
    (force: boolean) => loadRevenueBreakdown(symbol!, view, pro, force, listing),
    [symbol, listing, view, pro, session.requestKey],
  );
  const resource = usePaneResource(symbol ? loader : null, {
    focused,
    initialData: () => (symbol ? cachedRevenueBreakdown(symbol, view, pro, listing) : null),
    clearOnError: (error) => error instanceof Error && (error.message === NO_BREAKDOWN || error.message === NO_BREAKDOWN_YET),
  });

  const payload = useMemo(
    () => (resource.data ? reportedSpan(resource.data.payload) : null),
    [resource.data],
  );
  const periodLabel = useMemo(() => revenuePeriodLabeler(resource.data?.payload.periods ?? []), [resource.data]);
  useBusinessFallback(!resource.loading && (resource.error === NO_BREAKDOWN || resource.error === NO_BREAKDOWN_YET || payload?.rows.length === 0));
  const preview = payload?.access === "preview";
  useRemoteUiNode(preview ? {
    role: "report-notice",
    label: "Revenue preview",
    getMetadata: () => ({
      text: !payload.lockedRows ? "Latest fiscal year. Upgrade for quarterly and geographic revenue." : `Preview: ${payload.lockedRows} ${payload.lockedRows === 1 ? "row" : "rows"} held back (Gloom Pro).`,
      key: "lockedRows",
      value: payload.lockedRows,
    }),
  } : null);
  const noun = VIEW_NOUNS[payload?.view ?? view];
  const reported = payload ? reportedPeriods(payload) : [];
  const latest = reported.at(-1);

  usePaneStatusLinkFooter({
    registrationId: "revenue-breakdown",
    focused,
    url: latest ? filingPageUrl(latest.filing) : null,
    // An SEC filing opens in the SEC pane; an exchange's report in the browser, at its page.
    onOpen: (url) => openFilingLink(url, { symbol }),
    showOpenHint: !!latest,
    loading: resource.loading,
    error: payload ? resource.error : null,
    // Years of periods would push the newest filing out of the footer: the last two are linked.
    info: latest ? reported.slice(-2).map((period) => ({
      id: `filing:${period.end}`,
      parts: [{ text: period.filing.filed ? `${periodLabel(period)} filed ${period.filing.filed}` : periodLabel(period), tone: "value" as const }],
      capture: true,
      onPress: () => openFilingLink(filingPageUrl(period.filing), { symbol }),
    })) : payload?.filed ? [{ id: "filed", parts: [{ text: `filed ${payload.filed}`, tone: "muted" as const }] }] : [],
    stale: !!payload && resource.data?.stale,
    hints: proUpgradeHints(preview, openUpgrade, { id: "revenue-upgrade" }),
  });

  const rows = useMemo(() => (payload ? sortRevenueRows(payload.rows, sort) : []), [payload, sort]);
  const sharedMax = useMemo(() => (payload ? sharedMaximum(payload.rows) : 0), [payload]);
  const mix = useMemo(() => mixLevels(payload?.rows ?? []), [payload]);
  const items = useMemo<Item[]>(() => {
    const real = rows.map((row) => ({ kind: "row" as const, row }));
    if (!preview || !payload) return real;
    const count = Math.min(MAX_LOCKED_ROWS, payload.lockedRows);
    const labelAt = Math.floor((count - 1) / 2);
    return [...real, ...Array.from({ length: count }, (_, index) => ({ kind: "locked" as const, index, label: index === labelAt }))];
  }, [payload, preview, rows]);
  const columns = useMemo<DataTableColumn[]>(() => {
    if (!payload) return [];
    // In the terminal the upgrade line sits in the label column, so it must fit there.
    const labelFloor = preview && !isDesktopWeb ? `Upgrade to see every ${noun.plural}`.length + 4 : 0;
    return revenueColumns(payload, mode, periodLabel, width, labelFloor);
  }, [isDesktopWeb, mode, noun.plural, payload, periodLabel, preview, width]);

  // The quarter under the pointer. Moving between bars sends an out before
  // the next over, so clearing waits a beat and a new hover cancels it.
  const [hover, setHover] = useState<(BarHover & { rowKey: string }) | null>(null);
  const clearTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (clearTimer.current) clearTimeout(clearTimer.current); }, []);
  const hoverRow = useCallback((rowKey: string, next: BarHover | null) => {
    if (clearTimer.current) clearTimeout(clearTimer.current);
    clearTimer.current = null;
    if (next) setHover({ ...next, rowKey });
    else clearTimer.current = setTimeout(() => setHover(null), 80);
  }, []);
  const hoverText = useMemo(() => {
    if (!hover || !payload) return null;
    const row = payload.rows.find((item) => item.key === hover.rowKey);
    const period = payload.periods[hover.index];
    if (!row || !period) return null;
    const value = row.values[hover.index] ?? null;
    return `${periodLabel(period)}  ${value === null ? "not reported" : revenueAmount(value)}`;
  }, [hover, payload, periodLabel]);

  const placeholder = blendHex(colors.bg, colors.textMuted, 0.35);
  const renderCell = useCallback((item: Item, column: DataTableColumn): DataTableCell => {
    if (item.kind === "locked") {
      if (column.id === "label" && item.label && !isDesktopWeb) {
        const text = `Upgrade to see every ${noun.plural}`;
        return { text, content: <UpgradeLabel text={text} onPress={openUpgrade} role="revenue-upgrade" />, onMouseDown: openUpgrade };
      }
      const periods = payload?.periods.length ?? 0;
      if (column.id === "trend") {
        const bars = <QuarterBars levels={placeholderLevels(periods, item.index)} width={column.width} muted />;
        return { text: "", content: isDesktopWeb ? <Blurred>{bars}</Blurred> : bars };
      }
      if (column.id === "mix") {
        // Shorter than the rows shown, as the rows held back are.
        const bar = <MixBar level={0.3 * placeholderLevels(1, item.index)[0]!} width={column.width} muted />;
        return { text: "", content: isDesktopWeb ? <Blurred>{bar}</Blurred> : bar };
      }
      const size = column.id === "label" ? 8 + ((item.index * 5) % 9) : 5;
      if (isDesktopWeb) {
        const sample = column.id === "label" ? "Hidden line of business".slice(0, size + 4) : "12.3B";
        return { text: "", content: <Blurred><Text fg={colors.textDim}>{sample}</Text></Blurred> };
      }
      return { text: "░".repeat(Math.min(size, column.width - 1)), color: placeholder };
    }
    const row = item.row;
    if (column.id === "label") return { text: row.label, color: colors.text };
    if (column.id === "trend") {
      return {
        text: "",
        content: (
          <QuarterBars
            levels={barLevels(row.values, mode, sharedMax)}
            width={column.width}
            activeIndex={hover?.rowKey === row.key ? hover.index : null}
            onHover={(next) => hoverRow(row.key, next)}
          />
        ),
      };
    }
    if (column.id === "mix") return { text: "", content: <MixBar level={mix.get(row.key) ?? null} width={column.width} /> };
    if (column.id === "revenue") return { text: revenueAmount(row.values.at(-1) ?? null), color: colors.textBright };
    if (column.id === "ttm") return { text: revenueAmount(row.ttm), color: colors.text };
    if (column.id === "share") return { text: sharePercent(row.share), color: colors.text };
    if (column.id === "yoy") return { text: growthPercent(row.yoy), color: row.yoy === null ? colors.textDim : priceColor(row.yoy) };
    return { text: revenueAmount(row.values[Number(column.id.slice(1))] ?? null), color: colors.textDim };
  }, [colors, hover, hoverRow, isDesktopWeb, mix, mode, noun.plural, openUpgrade, payload?.periods.length, placeholder, sharedMax]);

  if (!symbol) return <EmptyState title="Select a ticker." />;
  if (!payload && resource.error === NO_BREAKDOWN) {
    return <EmptyState title={NO_BREAKDOWN_STATE.title} hint={NO_BREAKDOWN_STATE.hint} />;
  }
  if (!payload && resource.error === NO_BREAKDOWN_YET) return <EmptyState title={NO_BREAKDOWN_YET} />;

  return (
    <PaneStatusBody
      loading={resource.loading && !payload}
      error={!payload ? resource.error : null}
      subject="revenue breakdown"
    >
      {payload ? (
        <DataTableView<Item>
          columns={columns}
          // Reporting quarters in time order, then the latest and TTM.
          columnReorder={false}
          // Should the table still come up short, the bars go before a figure does.
          columnDropOrder={MIX_FIRST}
          items={items}
          focused={focused}
          rootWidth={width}
          rootHeight={height}
          selection={{ kind: "none" }}
          getItemKey={(item) => (item.kind === "row" ? item.row.key : `locked:${item.index}`)}
          sortColumnId={sort.column}
          sortDirection={sort.direction}
          onHeaderClick={(column) => setSort((old) => nextRevenueSort(old, column))}
          renderCell={renderCell}
          emptyStateTitle={`No ${noun.plural} rows.`}
          showHorizontalScrollbar={mode === "text" || !!latest}
          bodyAfter={preview && !payload.lockedRows ? (
            <UpgradeLabel text="Upgrade for quarterly history and regions" onPress={openUpgrade} role="revenue-upgrade" />
          ) : preview && isDesktopWeb ? (
            <LockedOverlay
              rows={items.length - rows.length}
              text={`Upgrade to see every ${noun.plural}`}
              onPress={openUpgrade}
              role="revenue-upgrade"
            />
          ) : undefined}
          resetScrollKey={`${payload.symbol}:${payload.view}:${mode}`}
          openAtEnd={newestRight || !!latest}
          rootBefore={(
            <QueryBar
              width={Math.max(1, width - 2)}
              filters={[{
                id: "view",
                label: "Split",
                inline: true,
                value: payload.view,
                options: REVENUE_VIEWS.map((option) => ({
                  value: option,
                  label: preview && option !== payload.view ? `${VIEW_NOUNS[option].label} · Pro` : VIEW_NOUNS[option].label,
                  disabled: !preview && !payload.views.includes(option),
                })),
                onChange: (value: RevenueBreakdownView) => preview ? openUpgrade() : setView(value),
              }]}
              view={latest ? undefined : {
                value: mode,
                options: REVENUE_MODES,
                onChange: (value: RevenueMode) => setMode(value),
              }}
              // The terminal has no pointer tooltip, so the hovered quarter reads out here.
              meta={!isDesktopWeb && hover && hoverText
                ? `${payload.rows.find((item) => item.key === hover.rowKey)?.label ?? ""}  ${hoverText}`
                : latest?.revenueLabel.toLowerCase() === "insurance revenue" ? `${payload.currency} · Insurance revenue` : payload.currency}
            />
          )}
        />
      ) : null}
      {isDesktopWeb && hover && hoverText && hover.x !== undefined && hover.y !== undefined ? (
        <Popover
          open
          onOpenChange={(open) => { if (!open) setHover(null); }}
          trigger={null}
          anchorPoint={{ x: hover.x, y: hover.y + 14 }}
          focusOnOpen={false}
          density="menu"
          label="Quarter value"
        >
          <Text fg={colors.textBright}>{hoverText}</Text>
        </Popover>
      ) : null}
    </PaneStatusBody>
  );
}

export function RevenueResearchTab({ width, height, focused }: TickerResearchTabProps) {
  return <RevenueBreakdownView width={width} height={height} focused={focused} />;
}

export function RevenueBreakdownPane({ width, height, focused }: PaneProps) {
  return (
    <PaneFooterScope active>
      <RevenueBreakdownView width={width} height={height} focused={focused} />
    </PaneFooterScope>
  );
}
