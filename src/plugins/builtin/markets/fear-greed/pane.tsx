import { useMemo } from "react";
import type { ThemeColors } from "../../../../theme/colors";
import { blendForContrast, higherContrast } from "../../../../theme/color-utils";
import { useThemeColors } from "../../../../theme/theme-context";
import { TONE_TEXT_MIN } from "../../../../theme/themes";
import { usePaneSurface } from "../../../../components/layout/pane/surface";
import {
  EmptyState,
  PaneStatusBody,
  SectionHeading,
  SpeedometerGauge,
  StatGrid,
  statGridRows,
  usePaneStatusFooter,
  type StatItem,
} from "../../../../components";
import { savedCopyFooterSegment } from "../../../../components/layout/pane/footer";
import { staleFooterSegment } from "../../../../components/layout/pane/status-footer";
import { isTransientFailure } from "../../../../api-client/errors";
import { usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { useAsyncResource } from "../../../../react/async-resource";
import type { PaneProps } from "../../../../types/plugin";
import { Box, ScrollBox, useUiCapabilities, useUiHost } from "../../../../ui";
import { useAutoRefresh, useUtcDay } from "../../../../react/auto-refresh";
import { useAppLanguage } from "../../../../i18n/react";
import { reportFooterInfo } from "../../shared/source-footer";
import { fearGreedHeadless, fearGreedReport } from "./headless";
import { getCachedFearGreedData, loadFearGreed, type FearGreedLoadResult } from "./cache";
import { desktopGaugeRows, gaugeCells } from "../../../../components/speedometer-gauge/model";
import { IndexHistoryChart, IndicatorChart, sentimentPlotRows } from "./charts";
import type { FearGreedData } from "./data";
import {
  fearGreedGaugeSegments,
  formatScore,
  ratingColor,
  ratingLabel,
  sentimentText,
} from "./format";

function previousScoreItems(data: FearGreedData, palette: ThemeColors, width: number, chinese: boolean): StatItem[] {
  // Leave space for all four numbers in a short, docked Macro pane.
  const compact = width < 36 && !chinese;
  return [
    { id: "close", label: compact ? "Prev" : "Prev close", value: data.overall.previousClose },
    { id: "week", label: compact ? "1W ago" : "1 week ago", value: data.overall.previousWeek },
    { id: "month", label: compact ? "1M ago" : "1 month ago", value: data.overall.previousMonth },
    { id: "year", label: compact ? "1Y ago" : "1 year ago", value: data.overall.previousYear },
  ].map(({ id, label, value }) => ({
    id,
    label: sentimentText(label),
    value: formatScore(value),
    ...(value == null
      ? { tone: "muted" as const }
      : { color: ratingColor(value < 25 ? "extreme fear" : value < 45 ? "fear" : value <= 55 ? "neutral" : "greed", palette) }),
  }));
}

const MIN_HISTORY_ROWS = 5;

/** The dial and the year's line with its dates fit a short pane together: the dial loses its foot, then the line its spare height. */
function fitDialAndHistory(rows: number, width: number, cells: number, cellWidthPx?: number, cellHeightPx?: number): { compact: boolean; historyRows: number } {
  const full = sentimentPlotRows(width);
  // A row of space above the line, and one above the dial unless it is compact.
  const left = (compact: boolean) => rows - (compact ? 1 : 2) - desktopGaugeRows(cells, compact, cellWidthPx, cellHeightPx);
  const compact = left(false) < full;
  return { compact, historyRows: Math.min(full, Math.max(MIN_HISTORY_ROWS, left(compact))) };
}

const loadFearGreedResource = (force: boolean) => loadFearGreed(force);

export function FearGreedPane({ paneId, focused, width, height }: PaneProps) {
  const isDesktopWeb = useUiHost().kind === "desktop-web";
  const { nativePaneChrome, cellWidthPx, cellHeightPx } = useUiCapabilities();
  const theme = useThemeColors();
  const surface = usePaneSurface() ?? theme.bg;
  const palette = useMemo(() => {
    const fallback = higherContrast(theme.text, theme.textBright, surface);
    const readable = (color: string) => blendForContrast(color, surface, fallback, TONE_TEXT_MIN);
    return { ...theme, positive: readable(theme.positive), negative: readable(theme.negative),
      marketUp: readable(theme.marketUp), marketDown: readable(theme.marketDown),
      neutral: readable(theme.neutral), warning: readable(theme.warning) };
  }, [surface, theme]);
  const language = useAppLanguage();
  const segments = useMemo(() => fearGreedGaugeSegments(palette).map((segment) => ({
    ...segment,
    label: sentimentText(segment.label),
    ...(segment.shortLabel ? { shortLabel: sentimentText(segment.shortLabel) } : {}),
  })), [language, palette]);
  const resource = useAsyncResource<FearGreedLoadResult>(loadFearGreedResource, { initialData: getCachedFearGreedData });
  const { loading, reload: refresh } = resource;
  const data = resource.data?.data ?? null;
  const stale = resource.data?.stale ?? false;
  // A copy kept because the refresh could not get through says when it was saved, as other panes' copies do.
  const savedAt = resource.data?.source === "stale-fallback" && isTransientFailure(resource.data.error) ? resource.data.fetchedAt : null;
  const error = resource.error ?? (savedAt == null ? resource.data?.refreshError : null) ?? null;
  const lastRefreshed = resource.data?.fetchedAt ?? null;

  useAutoRefresh(stale ? null : lastRefreshed, refresh);

  usePaneRefreshKey(refresh, { focused });

  const utcDay = useUtcDay();
  const loaded = resource.data;
  const footerInfo = useMemo(() => [
    ...(data ? [{
      id: "score",
      parts: [
        { text: `${formatScore(data.overall.score)} ${sentimentText(ratingLabel(data.overall.rating))}`, color: ratingColor(data.overall.rating, palette), bold: true },
      ],
    }] : []),
    // Its source and when CNN published the reading, as `fn FNG` ends, a stale one with its warning beside it;
    // a saved copy says when it was saved instead.
    ...(savedAt != null ? [savedCopyFooterSegment("saved-copy", savedAt, Date.now(), loading)] : [
      ...(loaded?.data ? reportFooterInfo(fearGreedHeadless, fearGreedReport({ ...loaded, stale: false })) : []),
      ...(stale ? [staleFooterSegment()] : []),
    ]),
  ], [data, language, loaded, loading, savedAt, stale, utcDay, palette]);
  usePaneStatusFooter({ registrationId: paneId, loading, error, info: footerInfo });

  const previousScores = useMemo(() => (data ? previousScoreItems(data, palette, width, language === "zh-CN") : []), [data, language, palette, width]);

  if (loading && !data) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        <PaneStatusBody loading align="center" loadingLabel="Loading Fear & Greed..." />
      </Box>
    );
  }

  if (!data) {
    return <EmptyState status={error ? "error" : "empty"} title={sentimentText("Fear & Greed unavailable.")} message={error ?? undefined} />;
  }

  const gaugeMinWidth = isDesktopWeb ? Math.min(34, Math.max(1, width - 2)) : undefined;
  const fit = nativePaneChrome
    ? fitDialAndHistory(height - statGridRows(previousScores, width), width, gaugeCells(width, gaugeMinWidth), cellWidthPx, cellHeightPx)
    : null;

  return (
    <Box flexDirection="column" width={width} height={height}>
      <StatGrid items={previousScores} width={width} />
      <ScrollBox flexGrow={1} flexBasis={0} minHeight={0} scrollY focusable={false}>
        <Box flexDirection="column" paddingBottom={1}>
          <SpeedometerGauge
            value={data.overall.score}
            currentLabel={sentimentText("Current reading")}
            valueLabel={sentimentText(ratingLabel(data.overall.rating))}
            width={width}
            segments={segments}
            minWidth={gaugeMinWidth}
            compact={fit?.compact}
          />
          <IndexHistoryChart data={data} width={width} height={fit?.historyRows} focused={focused} />
          <Box paddingX={1} marginTop={2}>
            <SectionHeading title="Indicators" />
          </Box>
          {data.indicators.map((indicator) => (
            <IndicatorChart key={indicator.definition.id} indicator={indicator} width={width} />
          ))}
        </Box>
      </ScrollBox>
    </Box>
  );
}
