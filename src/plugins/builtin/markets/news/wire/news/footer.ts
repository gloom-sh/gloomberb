import { translatedHintLabel } from "../../../../../../components/ui/key-hint-words";
import { useMemo } from "react";
import type { PaneFooterSegment } from "../../../../../../components";
import { delayedFooterSegment } from "../../../../../../components/layout/pane/footer/model";
import type { NewsAccess } from "../../../../../../news/types";
import type { CloudAltLocalNewsPayload } from "../../../../../../api-client/altdata";
import { getLanguage, t, tf } from "../../../../../../i18n";
import { useAppLanguage } from "../../../../../../i18n/react";
import { CLOUD_PLAN_KEY, useCloudAccessFooter, useCloudUpgradeAction } from "../../../../../cloud-ui";
import { cloudNewsFreshness, cloudPlanRealtimeAccess } from "../../../../shared/report-freshness";
import { apiClient } from "../../../../../../api-client";
import { CLOUD_NEWS_DELAY_HOURS } from "../../../../../../api-client/plan-access";
import { usePaneStatusLinkFooter } from "../../../../../../components/layout/pane/status-footer";
import { useRemoteUiNode } from "../../../../../../remote/semantic-tree";

interface NewsFooterArticle {
  title?: string | null;
  source?: string | null;
  url?: string | null;
  publishedAt?: Date | null;
}

/** Whether a story was out before the free tier's delay: every plan reads it the same, so no delay sits beside it. */
function publishedBeforeNewsDelay(article: NewsFooterArticle | null | undefined, now = Date.now()): boolean {
  const published = article?.publishedAt?.getTime();
  return published != null && Number.isFinite(published) && now - published >= CLOUD_NEWS_DELAY_HOURS * 3_600_000;
}

interface UseNewsArticleFooterOptions {
  registrationId: string;
  focused: boolean;
  article: NewsFooterArticle | null | undefined;
  info?: PaneFooterSegment[];
  loading?: boolean;
  error?: string | null;
  onPopOut?: () => void;
  /** Which news the list on screen is, from the service's answer; null or absent when it did not say. */
  feedAccess?: NewsAccess | null;
  regionalAccess?: Pick<CloudAltLocalNewsPayload, "pro" | "locked"> | null;
}

/** Whether the stories are the live wire: what the service's answer said when it said. */
export function newsFeedRealtime(feedAccess: NewsAccess | null): boolean | null {
  if (feedAccess) return feedAccess === "realtime";
  if (!apiClient.isSignedIn() && !apiClient.isDisplayScopePending()) return false;
  return cloudPlanRealtimeAccess(apiClient.getCurrentUser()) === false ? false : null;
}

export function useNewsArticleFooter({
  registrationId,
  focused,
  article,
  info,
  loading = false,
  error,
  onPopOut,
  feedAccess = null,
  regionalAccess,
}: UseNewsArticleFooterOptions) {
  const language = useAppLanguage();
  const delayLabel = tf("{count}h", { count: CLOUD_NEWS_DELAY_HOURS });
  const realtime = regionalAccess === undefined ? newsFeedRealtime(feedAccess) : null;
  const preview = regionalAccess && !regionalAccess.pro && regionalAccess.locked > 0;
  const openPro = useCloudUpgradeAction("regional-news-footer");
  const { access, hint: upgradeHint, segment } = useCloudAccessFooter({
    delayLabel,
    focused,
    degraded: realtime === false,
    segmentId: "news-access",
    placement: "news-footer",
    shortcutScope: `${registrationId}:news-upgrade`,
  });
  const storyPastDelay = publishedBeforeNewsDelay(article);

  // A report or capture dates the list by its newest story, named so it is not read as the time now.
  useRemoteUiNode({
    role: "report-freshness",
    label: "News freshness",
    getMetadata: () => ({ ...cloudNewsFreshness(realtime) }),
  });

  const accessInfo = useMemo<PaneFooterSegment[]>(() => {
    // Real-time news needs no word; a trial keeps its days-left segment, which manages the plan.
    if (realtime === true && !access.isTrialActive) return [];
    // A story open from before the delay was never held back; the list's delay comes back with the list.
    if (storyPastDelay && !access.isTrialActive) return [];
    // Held back although the account has real-time news (a read that went out before its session): say so, without a pitch.
    if (feedAccess === "delayed" && access.hasLiveAccess) {
      return [delayedFooterSegment({ id: "news-access", detail: tf("{delay} delayed", { delay: delayLabel }), delay: delayLabel })];
    }
    return segment ? [segment] : [];
  }, [access.hasLiveAccess, access.isTrialActive, delayLabel, feedAccess, language, realtime, segment, storyPastDelay]);
  const footerInfo = useMemo<PaneFooterSegment[]>(() => [...accessInfo, ...(preview ? [{
    id: "news-preview",
    inWords: "plan" as const,
    parts: [{ text: tf("{count} more with Pro", { count: regionalAccess.locked }), tone: "warning" as const }],
    onPress: openPro,
    ...(access.isTrialActive ? {} : {
      shortcut: CLOUD_PLAN_KEY,
      label: getLanguage() === "zh-CN" ? t("Upgrade to Pro") : "Upgrade to Pro",
    }),
  }] : []), ...(info ?? [])], [access.isTrialActive, accessInfo, info, language, openPro, preview, regionalAccess]);

  // The story's header names its source, so the footer keeps to the link.
  usePaneStatusLinkFooter({
    registrationId,
    focused,
    url: article?.url,
    info: footerInfo,
    // [o]pen is appended after these, so the story's own actions stay rightmost.
    hints: [
      ...(upgradeHint ? [upgradeHint] : []),
      ...(onPopOut ? [{ id: "pop-out", key: "p", label: translatedHintLabel("Pop Out", "op out"), onPress: onPopOut }] : []),
    ],
    showOpenHint: true,
    loading,
    error,
  });
}
