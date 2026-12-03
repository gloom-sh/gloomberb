import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { confirmDialog, Notice, StatGrid, type StatItem } from "../../../../components";
import { apiClient, type CalendarFeed } from "../../../../api-client";
import { ApiRequestError } from "../../../../api-client/errors";
import { t } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { Box, useRendererHost } from "../../../../ui";
import { useDialog } from "../../../../ui/dialog";
import { formatTimeAgo } from "../../../../utils/datetime-format";
import { logFailure } from "../../../../utils/log-failure";

type CalendarLinkMessage ={ tone: "info" | "success" | "error"; text: string };

function errorText(error: unknown, fallback: string): string {
  // A server without the endpoint yet answers 404 for the route itself.
  if (error instanceof ApiRequestError && error.status === 404) return t("Calendar links are not available yet.");
  return error instanceof Error && error.message ? error.message : fallback;
}

/** The account's calendar link and what copying or replacing it came to. */
export interface CalendarLink {
  feed: CalendarFeed | null;
  loading: boolean;
  loadError: string | null;
  /** A copy or a replacement is running. */
  busy: boolean;
  /** What the last copy or replacement came to. */
  message: CalendarLinkMessage | null;
  /** The link, once copied, to select by hand where the copy did not land. */
  shownUrl: string | null;
  /** Loads the link again after a failed load, and settles once the answer is in. */
  retry: () => Promise<void>;
  /** Copies the link, creating it the first time. */
  copyLink: () => Promise<void>;
  /** Replaces the link after a confirm, and copies the new one. */
  regenerateLink: () => Promise<void>;
}

/**
 * The private calendar link of the signed-in account, for every surface that
 * offers it (the account pane's Calendar tab, Add to Calendar): one link to
 * subscribe to in Google, Apple or Outlook Calendar. It is never created on
 * load, only by the first copy. `sessionMarker` names the account: a new one
 * drops the link on screen and reads its own.
 *
 * The link is the secret: it stays in this state and on the clipboard, and
 * goes into no log, export, share or pane state.
 */
export function useCalendarLink(sessionMarker: string): CalendarLink {
  const renderer = useRendererHost();
  const dialog = useDialog();
  const [feed, setFeed] = useState<CalendarFeed | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<CalendarLinkMessage | null>(null);
  const [shownUrl, setShownUrl] = useState<string | null>(null);
  const busyRef = useRef(false);

  // A failed load lands in `loadError`. Retry waits on it, to stay busy until the answer is in.
  const loadAndWait = useCallback(async (isCurrent: () => boolean = () => true) => {
    setLoading(true);
    setLoadError(null);
    try {
      const next = await apiClient.getCalendarFeed();
      if (isCurrent()) setFeed(next);
    } catch (error) {
      if (isCurrent()) setLoadError(errorText(error, t("Failed to load the calendar link.")));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, []);
  const load = useCallback((isCurrent?: () => boolean) => {
    loadAndWait(isCurrent).catch(logFailure("account-management.calendar-link", "Loading the calendar link failed"));
  }, [loadAndWait]);

  useEffect(() => {
    let current = true;
    // Another account's link must never linger on screen.
    setFeed(null);
    setShownUrl(null);
    setMessage(null);
    load(() => current);
    return () => {
      current = false;
    };
  }, [load, sessionMarker]);

  // Clipboard writes can fail (a browser after a network wait) or do nothing
  // (a terminal without OSC 52), and the footer cuts a long link short, so a
  // copied link also shows in the body until the surface closes.
  const copy = useCallback(async (url: string, copied: string) => {
    setShownUrl(url);
    try {
      await renderer.copyText(url);
      setMessage({ tone: "success", text: copied });
    } catch {
      setMessage({ tone: "info", text: t("Copy failed. Select the link below.") });
    }
  }, [renderer]);

  const run = useCallback(async (task: () => Promise<void>, failure: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await task();
    } catch (error) {
      setMessage({ tone: "error", text: errorText(error, failure) });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  const copyLink = useCallback(() => run(async () => {
    // An existing link is copied straight away, without a request first.
    const current = feed ?? await apiClient.ensureCalendarFeed();
    setFeed(current);
    setLoadError(null);
    await copy(current.url, t("Link copied."));
  }, t("Failed to create the calendar link.")), [copy, feed, run]);

  const regenerateLink = useCallback(async () => {
    if (!feed || busyRef.current) return;
    const confirmed = await confirmDialog(dialog, {
      title: t("Regenerate Link"),
      body: [
        t("Calendars using the current link stop updating."),
        t("Add the new link to keep them current."),
      ],
      confirmLabel: t("Regenerate"),
      confirmVariant: "danger",
    });
    if (!confirmed) return;
    await run(async () => {
      const next = await apiClient.rotateCalendarFeed();
      setFeed(next);
      await copy(next.url, t("New link copied. The old one no longer works."));
    }, t("Failed to regenerate the calendar link."));
  }, [copy, dialog, feed, run]);

  return { feed, loading, loadError, busy, message, shownUrl, retry: loadAndWait, copyLink, regenerateLink };
}

/** Whether the link is live and when a calendar app last read it. */
export function CalendarLinkStats({ feed, width }: { feed: CalendarFeed; width: number }) {
  const language = useAppLanguage();
  const stats = useMemo<StatItem[]>(() => [
    { id: "link", label: "Link", value: t("Active"), tone: "positive", detail: t("updates on its own") },
    {
      id: "read",
      label: "Last read",
      value: feed.lastFetchedAt ? formatTimeAgo(feed.lastFetchedAt) : t("Not yet"),
      detail: feed.lastFetchedAt ? undefined : t("add it in a calendar app"),
      tone: feed.lastFetchedAt ? undefined : "muted",
    },
  ], [feed, language]);
  return <StatGrid items={stats} width={width} />;
}

/** The copied link, to select by hand: nothing until a copy. */
export function CalendarLinkText({ url }: { url: string | null }) {
  return url ? <Box data-gloom-selectable="true"><Notice tone="muted">{url}</Notice></Box> : null;
}
