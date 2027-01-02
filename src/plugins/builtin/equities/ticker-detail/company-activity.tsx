import { useCallback, useMemo, useState } from "react";
import { apiClient } from "../../../../api-client";
import { usePlanAccess } from "../../../../api-client/plan-access";
import { DataTableView, PaneStatusBody, QueryBar, type DataTableColumn } from "../../../../components";
import { usePaneStatusLinkFooter } from "../../../../components/layout/pane/status-footer";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import { useThemeColors } from "../../../../theme/theme-context";
import type { TickerResearchTabProps } from "../../../../types/plugin";
import { Text, useUiCapabilities } from "../../../../ui";
import { publicTickerKey } from "../../../../utils/exchanges";
import { safeExternalUrl } from "../../../../utils/external-url";
import { logFailure } from "../../../../utils/log-failure";
import { Blurred, LockedOverlay, proUpgradeHints, SignInWall, UpgradeLabel, useCloudUpgradeAction } from "../../../cloud-ui";
import { useOpenFilingLink } from "../../shared/open-filing";
import { usePaneResource } from "../../shared/pane-resource";
import { useResearchCloudSession } from "../../shared/research-cloud-session";
import { useBusinessFallback } from "./business-coverage";

type Size = Pick<TickerResearchTabProps, "width" | "height" | "focused">;
type Subject = "contracts" | "apps" | "hiring" | "social";
type Row = { id: string; cells: Array<string | number | null>; url?: string | null; locked?: boolean };
type Table = { columns: string[]; rows: Row[] };
type Result = {
  main: Table;
  alternate?: Table;
  next?: string | null;
  upgrade?: string;
  locked?: number;
  note?: string;
};
type Contract = {
  id: string; title: string; awardDate: string; agency: { name: string }; currency: string;
  awardAmount?: string | null; obligatedAmount?: string | null; sourceUrl: string;
  revenueComparison: { percent: number } | null;
};
type Contracts = {
  access: "preview" | "full"; rows: Contract[]; nextCursor: string | null;
  agencies: { key: string; label: string; count: number; awardAmount: string | null; currency: string; awardType: string }[];
};
type Apps = {
  access: "preview" | "pro"; page: { nextOffset: number | null }; locked: { apps: number };
  apps: { name: string; country: string; chart: string; rank: number | null; rankChange7d: number | null;
    store: string; observedAt: string; sourceUrl: string; stale: boolean }[];
  history: { date: string; appCount: number; countryCount: number; rating: number | null; attentionScore: number | null }[];
};
type Week = { observedAt: string; openCount: number; added: number | null; removed: number | null; netChange: number | null };
type Hiring = {
  preview: boolean; latest: Week | null; series: Week[]; status: string;
  coverage: { sourceUrls: string[]; scope?: string }; locked: { history: number };
};
type Social = {
  symbol: string; x: { days: { day: string; mentions: number; closed: boolean }[] };
  reddit: { days: { day: string; mentions: number }[] };
  wikipedia: { days: { day: string; views: number }[] };
  topPosts: { id: string; author: string; day: string; text: string; url: string; views: number | null }[];
};

function amount(value: string | null | undefined, currency: string) {
  return value == null ? null : `${currency} ${Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

const signed = (value: number | null) => value == null ? null : value > 0 ? `+${value.toLocaleString("en-US")}` : value;
const alternateNames = { apps: "History", social: "Top posts", contracts: "Agencies", hiring: "" };
const names = { apps: "App ranks", social: "Daily mentions", contracts: "Awards", hiring: "Open roles" };

async function activity(subject: Subject, symbol: string, cursor: string, signal: AbortSignal): Promise<Result> {
  const read = <T,>(path: string) => apiClient.requestJson<T>(path, { signal });
  const ticker = encodeURIComponent(symbol);
  if (subject === "contracts") {
    const page = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    const data = await read<Contracts>(`/cloud/awards?ticker=${ticker}&limit=100${page}`);
    const full = data.access === "full";
    return {
      main: {
        columns: ["Award", "Agency", "Date", "Value", ...(full ? ["% of revenue"] : [])],
        rows: data.rows.map(row => ({
          id: row.id, url: row.sourceUrl, cells: [row.title, row.agency.name, row.awardDate,
            amount(row.awardAmount, row.currency) ?? (row.obligatedAmount ? `${amount(row.obligatedAmount, row.currency)} obligated` : null),
            row.revenueComparison ? `${row.revenueComparison.percent.toFixed(2)}%` : null],
        })),
      },
      alternate: full && data.agencies.length ? {
        columns: ["Agency", "Awards", "Type", "Value"],
        rows: data.agencies.map((row, i) => ({ id: String(i), cells: [row.label, row.count, row.awardType, amount(row.awardAmount, row.currency)] })),
      } : undefined,
      next: data.nextCursor,
      upgrade: full ? undefined : "Upgrade for all awards, agencies and revenue comparisons",
    };
  }
  if (subject === "apps") {
    const data = await read<Apps>(`/cloud/app-attention/${ticker}?days=90&offset=${cursor || "0"}`);
    const full = data.access === "pro";
    return {
      main: {
        columns: ["App", "Market", "Chart", "Rank", "7d change", "Store", "Observed"],
        rows: data.apps.map((row, i) => ({
          id: String(i), url: row.sourceUrl, cells: [row.name, row.country, row.chart, row.rank, signed(row.rankChange7d),
            row.store, row.observedAt.slice(0, 10) + (row.stale ? " · stale" : "")],
        })),
      },
      alternate: full && data.history.length ? {
        columns: ["Date", "Apps", "Countries", "Rating", "Attention"],
        rows: data.history.toReversed().map(row => ({ id: row.date, cells: [row.date, row.appCount, row.countryCount, row.rating, row.attentionScore] })),
      } : undefined,
      next: data.page.nextOffset?.toString(),
      locked: data.locked.apps,
      upgrade: full ? undefined : "Upgrade for all apps and rank history",
    };
  }
  if (subject === "hiring") {
    const data = await read<Hiring>(`/cloud/hiring/${ticker}`);
    const weeks = data.preview ? data.latest ? [data.latest] : [] : data.series.toReversed();
    return {
      main: {
        columns: ["Observed", "Open roles", "Weekly change", ...(data.preview ? [] : ["Added", "Removed"])],
        rows: weeks.map(week => ({
          id: week.observedAt, url: data.coverage.sourceUrls[0],
          cells: [week.observedAt.slice(0, 10), week.openCount, signed(week.netChange), week.added, week.removed],
        })),
      },
      note: [data.status === "stale" ? "Last known openings" : null, data.coverage.scope].filter(Boolean).join(" · "),
      locked: Math.max(0, data.locked.history - weeks.length),
      upgrade: data.preview ? "Upgrade for hiring history, roles, locations and pay" : undefined,
    };
  }
  const data = await read<Social>(`/cloud/social-mentions?symbol=${ticker}&range=1y`);
  const x = new Map(data.x.days.map(row => [row.day, row]));
  const reddit = new Map(data.reddit.days.map(row => [row.day, row.mentions]));
  const wiki = new Map(data.wikipedia.days.map(row => [row.day, row.views]));
  const dates = [...new Set([...x.keys(), ...reddit.keys(), ...wiki.keys()])].sort().reverse();
  return {
    main: {
      columns: ["Day", "X mentions", "Reddit mentions", "Wikipedia views"],
      rows: dates.map(day => ({ id: day, cells: [x.get(day)?.closed === false ? `${day} · partial` : day,
        x.get(day)?.mentions ?? null, reddit.get(day) ?? null, wiki.get(day) ?? null] })),
    },
    alternate: data.topPosts.length ? {
      columns: ["Post", "Author", "Date", "Views"],
      rows: data.topPosts.map(post => ({ id: post.id, url: post.url, cells: [post.text.replace(/\s+/g, " "), post.author, post.day, post.views] })),
    } : undefined,
    note: data.symbol,
  };
}

function ActivityTable({ width, height, focused, subject, symbol }: Size & { subject: Subject; symbol: string }) {
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome;
  const openLink = useOpenFilingLink();
  const upgrade = useCloudUpgradeAction(subject);
  const openUpgrade = useCallback(() => {
    void upgrade().catch(logFailure("ticker-detail", "Open upgrade failed"));
  }, [upgrade]);
  const [pages, setPages] = useState([""]);
  const [alternate, setAlternate] = useState(false);
  const [selection, select] = useState<string | null>(null);
  const cursor = pages.at(-1)!;
  const load = useCallback((_force: boolean, signal: AbortSignal) =>
    activity(subject, symbol, cursor, signal), [subject, symbol, cursor]);
  const resource = usePaneResource(load, { focused, clearOnError: true, autoRefresh: false });
  const data = resource.data;
  const table = alternate && data?.alternate ? data.alternate : data?.main;
  const count = data?.upgrade ? Math.min(2, data.locked ?? 0) : 0;
  const columns = useMemo<DataTableColumn[]>(() => table?.columns.map((label, i) => ({
    id: String(i), label, width: i === 0 ? 22 : label === "Agency" || label === "Value" ? 24 : Math.max(12, label.length + 2),
    flexGrow: i === 0 ? 1 : 0,
    align: ["Award", "App", "Post", "Author", "Agency", "Store", "Date", "Day", "Observed", "Chart", "Market", "Type"].includes(label) ? "left" : "right",
  })) ?? [], [table]);
  const items = useMemo<Row[]>(() => table?.rows.length ? [...table.rows, ...Array.from({ length: count },
    (_, i) => ({ id: `lock-${i}`, cells: [], locked: true }))] : [], [table, count]);
  const selected = items.find(item => item.id === selection) ?? items[0];
  const url = safeExternalUrl(selected?.url);
  const lockedLabel = data?.locked ? `${data.locked.toLocaleString("en-US")} more · ${data.upgrade}` : data?.upgrade;
  useBusinessFallback(!resource.loading && !!data && !items.length);
  usePaneStatusLinkFooter({
    registrationId: `ticker-${subject}`, focused, url, showOpenHint: !!url, onOpen: openLink,
    loading: resource.loading, error: data ? resource.error : null,
    hints: [
      ...proUpgradeHints(data?.upgrade && items.length, openUpgrade),
      ...(!alternate && pages.length > 1 ? [{ id: "previous", key: "[", label: " previous", onPress: () => setPages(old => old.slice(0, -1)) }] : []),
      ...(!alternate && data?.next ? [{ id: "next", key: "]", label: " next", onPress: () => setPages(old => [...old, data.next!]) }] : []),
    ],
  });
  return <PaneStatusBody loading={resource.loading && !data} error={!data ? resource.error : null}
    subject={names[subject]} empty={!!data && !items.length} emptyTitle={`No ${names[subject].toLowerCase()} reported for ${symbol}.`}>
    {data && items.length ? <DataTableView<Row>
      rootWidth={width} rootHeight={height} focused={focused} columns={columns} items={items}
      sortColumnId={null} sortDirection="desc" emptyStateTitle={`No ${names[subject].toLowerCase()} reported.`}
      getItemKey={item => item.id} resetScrollKey={`${cursor}:${alternate}`} showHorizontalScrollbar
      selection={{ kind: "id", selectedId: selected?.id ?? null, getId: row => row.id, onChange: select }}
      onActivate={row => {
        if (row.locked) return openUpgrade();
        const link = safeExternalUrl(row.url);
        if (link) openLink(link);
      }}
      rootBefore={data.alternate || data.note ? <QueryBar width={width} meta={data.note} view={data.alternate ? {
        value: alternate ? "alternate" : "main", options: [
          { value: "main", label: names[subject] }, { value: "alternate", label: alternateNames[subject] },
        ], onChange: value => { select(null); setAlternate(value === "alternate"); },
      } : undefined} /> : undefined}
      renderCell={(row, column) => {
        if (row.locked) return desktop ? { text: "", content: <Blurred><Text fg={colors.textDim}>Additional records</Text></Blurred> }
          : { text: "Locked", color: colors.textDim, onMouseDown: openUpgrade };
        const value = row.cells[Number(column.id)];
        return { text: value == null ? "—" : typeof value === "number" ? value.toLocaleString("en-US") : value,
          color: column.id === "0" ? colors.textBright : colors.text };
      }}
      bodyAfter={lockedLabel ? desktop && count ? <LockedOverlay rows={count} text={lockedLabel} onPress={openUpgrade} />
        : <UpgradeLabel text={lockedLabel} onPress={openUpgrade} /> : undefined}
    /> : null}
  </PaneStatusBody>;
}

function Activity({ subject, ...size }: Size & { subject: Subject }) {
  const { ticker, symbol: key } = usePaneTickerIdentity();
  const symbol = key ? publicTickerKey(key, ticker?.metadata.exchange) : null;
  const session = useResearchCloudSession();
  const access = usePlanAccess();
  if (subject === "social" && !access.emailVerified) return <SignInWall placement="ticker-social" action="read social mentions" needsVerification={session.needsVerification} />;
  return symbol ? <ActivityTable key={`${symbol}:${session.accessKey}`} subject={subject} symbol={symbol} {...size} /> : null;
}

export const ContractsTab = (size: Size) => <Activity {...size} subject="contracts" />;
export const AppActivityTab = (size: Size) => <Activity {...size} subject="apps" />;
export const HiringSummaryTab = (size: Size) => <Activity {...size} subject="hiring" />;
export const SocialMentionsTab = (size: Size) => <Activity {...size} subject="social" />;
