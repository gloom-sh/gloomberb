import { useAppLanguage } from "../../../../i18n/react";
import { screenHeader, screenHint, screenText } from "./labels";
import { displayWidth, MISSING_VALUE } from "../../../../utils/format";
import { useCallback, useEffect, useState } from "react";
import { Box } from "../../../../ui";
import {
  DataTableView,
  QueryBar,
  StatGrid,
  statGridRows,
  usePaneFooter,
  usePaneNoticeFooter,
  useQueryBarSearch,
  type DataTableColumn,
  type StatItem,
} from "../../../../components";
import { FILL_REST } from "../../../../components/ui/fill";
import { usePaneResource } from "../../shared/pane-resource";
import { isAccessDenied } from "../../../../api-client/errors";
import type { ScreenDefinition } from "../../../../api-client/equity-screener";
import { useThemeColors } from "../../../../theme/theme-context";
import { fetchScreenCheck } from "./client";
import { screenNotices } from "./footer";
import { checkRows, screenCheckSummary } from "./screen-check";
import { timestampFooterSegment } from "../../../../components/layout/pane/footer/freshness";

interface ScreenTickerCheckProps {
  definition: ScreenDefinition;
  snapshotId?: string;
  width: number;
  height: number;
  focused: boolean;
  fetcher?: typeof fetchScreenCheck;
}

/** A check keeps the screen's snapshot; streaming prices never change its decisions. */
export function ScreenTickerCheck({
  definition,
  snapshotId,
  width,
  height,
  focused,
  fetcher = fetchScreenCheck,
}: ScreenTickerCheckProps) {
  const language = useAppLanguage();
  const colors = useThemeColors();
  const [draft, setDraft] = useState("");
  const [ticker, setTicker] = useState<string | null>(null);
  const search = useQueryBarSearch();
  const loader = useCallback((_force: boolean, signal: AbortSignal) => (
    fetcher(definition, ticker!, snapshotId, signal)
  ), [definition, fetcher, snapshotId, ticker]);
  useEffect(() => { search.focus(); }, [search.focus]);
  const resource = usePaneResource(ticker ? loader : null, {
    focused,
    autoRefresh: false,
    clearOnError: isAccessDenied,
    refreshKey: { enabled: !!ticker && !search.active },
  });
  const { data, loading, error } = resource;
  const submit = (value: string) => {
    const next = value.trim();
    if (!next) return;
    search.blur();
    if (next === ticker) resource.reload();
    else setTicker(next);
  };
  usePaneFooter("equity-screener:check", () => ({
    info: [
      ...(loading ? [{ id: "loading", progress: true, parts: [{ text: screenText("checking ticker"), tone: "muted" as const }] }] : []),
      // The snapshot's time when it is not today's.
      ...[timestampFooterSegment("snapshot", "snapshot", data?.snapshot.assembledAt)].filter((segment) => segment !== null),
    ],
    hints: [{
      id: "check",
      key: "c",
      label: screenHint("Check ticker", "heck ticker"),
      onPress: () => submit(draft),
      disabled: !draft.trim() || loading,
    }],
  }), [draft, ticker, loading, data, submit, language]);
  usePaneNoticeFooter({
    registrationId: "equity-screener:check-notices",
    focused,
    notices: [...screenNotices(data?.warnings), ...(error ? [error] : [])],
    states: [error],
  });
  const rawRows = data ? checkRows(data) : [];
  const rows = data && language !== "en" ? checkRows(data, screenText) : rawRows;
  const columns: DataTableColumn[] = [
    { id: "criterion", ...screenHeader("Criterion"), width: Math.max(26, ...rows.map((row) => displayWidth(row.criterion))), flexGrow: 1, align: "left" },
    { id: "value", ...screenHeader("Value"), width: Math.max(12, ...rows.map((row) => displayWidth(row.value))), align: "right" },
    { id: "result", ...screenHeader("Result"), width: Math.max(6, ...rows.map((row) => displayWidth(row.result))), align: "left" },
    { id: "asOf", ...screenHeader("As of"), width: Math.max(10, ...rows.map((row) => displayWidth(row.asOf))), align: "left" },
    ...(rows.some((row) => row.state !== "available" && row.state !== "missing")
      ? [{ id: "state", ...screenHeader("Data"), width: 12, align: "left" as const }]
      : []),
    ...(rows.some((row) => row.reason)
      ? [{ id: "reason", ...screenHeader("Reason"), width: 30, align: "left" as const }]
      : []),
  ];
  const stats: StatItem[] = data ? [
    { label: screenText("Listing"), value: data.row ? `${data.row.symbol}:${data.row.exchange}` : data.symbol, detail: data.row?.name ?? undefined },
    { label: screenText("Result"), value: screenText(screenCheckSummary(data)), tone: data.matches === null ? "muted" : data.matches ? "positive" : "negative" },
  ] : [];
  return (
    <Box width={width} flexDirection="column" {...FILL_REST}>
      <QueryBar
        width={width}
        filters={[{
          kind: "text",
          id: "ticker",
          label: screenText("Ticker"),
          value: draft,
          onChange: setDraft,
          placeholder: screenText("NVDA or NVDA:NASDAQ"),
          focused,
          ...search.searchProps,
          debounceMs: 0,
          width: 24,
          onSubmit: submit,
        }]}
      />
      {data ? <StatGrid width={width} items={stats} /> : null}
      <DataTableView
        columns={columns}
        items={rows}
        getItemKey={(row) => row.id}
        selection={{ kind: "none" }}
        focused={focused && !search.active}
        rootWidth={width}
        rootHeight={Math.max(1, height - 1 - statGridRows(stats, width))}
        status={{
          loading: loading && !data,
          error: !data ? error : null,
          empty: !ticker,
          subject: screenText("ticker check"),
          emptyTitle: screenText("Enter a ticker to check this screen."),
        }}
        renderCell={(row, column) => {
          const key = column.id as "criterion" | "value" | "result" | "asOf" | "state" | "reason";
          const text = key === "state" ? screenText(row.state) : row[key] ?? MISSING_VALUE;
          const raw = rawRows[Number(row.id)]?.[key];
          return {
            text,
            ...(raw != null && raw !== text ? { value: raw } : {}),
            color: key === "result"
              ? row.passes === null ? colors.textMuted : row.passes ? colors.positive : colors.negative
              : key === "reason" || key === "state" || key === "asOf" ? colors.textMuted : colors.text,
          };
        }}
        sortColumnId={null}
        sortDirection="asc"
        emptyStateTitle={screenText("No criteria in this screen.")}
      />
    </Box>
  );
}
