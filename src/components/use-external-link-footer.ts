import { useAppLanguage } from "../i18n/react";
import { translatedHintLabel } from "./ui/key-hint-words";
import { isPlainKey } from "../utils/keyboard";
import { useCallback, useMemo, useRef } from "react";
import { useShortcut } from "../react/input";
import { useRendererHost } from "../ui";
import {
  usePaneFooter,
  type PaneFooterSegment,
  type PaneHint,
} from "./layout/pane/footer";

interface UseExternalLinkFooterOptions {
  registrationId: string;
  focused: boolean;
  url: string | null | undefined;
  source?: string | null;
  info?: PaneFooterSegment[];
  hints?: PaneHint[];
  label?: string;
  showHint?: boolean;
  /** Opens the link in the app's own reader instead (an SEC filing in the SEC pane); the browser when absent. */
  onOpen?: (url: string) => void;
}

const EMPTY_INFO: PaneFooterSegment[] = [];
const EMPTY_HINTS: PaneHint[] = [];

function normalizeUrl(url: string | null | undefined): string | null {
  const trimmed = url?.trim();
  return trimmed ? trimmed : null;
}

export function useExternalLinkFooter({
  registrationId,
  focused,
  url: rawUrl,
  source,
  info = EMPTY_INFO,
  hints = EMPTY_HINTS,
  label = "link",
  showHint = true,
  onOpen,
}: UseExternalLinkFooterOptions) {
  const language = useAppLanguage();
  const rendererHost = useRendererHost();
  const url = normalizeUrl(rawUrl);
  const sourceLabel = source?.trim() || null;

  // Read when pressed, so an opener passed inline does not register a new footer every render.
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const openUrl = useCallback(() => {
    if (!url) return;
    if (onOpenRef.current) onOpenRef.current(url);
    else void rendererHost.openExternal(url);
  }, [rendererHost, url]);

  useShortcut((event) => {
    // A plain `o` only: Cmd/Ctrl+Shift+O pops the pane out.
    if (!focused || !url || event.targetEditable || !isPlainKey(event, "o")) return;
    event.stopPropagation?.();
    event.preventDefault?.();
    openUrl();
  });

  const footer = useMemo(() => {
    const contextLabel = label.trim() || "link";
    const linkInfo: PaneFooterSegment[] = url && sourceLabel
      ? [{
        id: "external-link",
        onPress: openUrl,
        parts: [
          // "ASX announcements" says what it is; "announcements ASX announcements" says it twice.
          ...(sourceLabel.toLowerCase().includes(contextLabel.toLowerCase()) ? []
            : [{ text: contextLabel === "link" ? "source" : contextLabel, tone: "label" as const }]),
          { text: sourceLabel, tone: "value" as const },
        ],
      }]
      : [];

    return {
      info: [...info, ...linkInfo],
      hints: [
        ...hints,
        ...(url && showHint ? [{ id: "open", key: "o", label: translatedHintLabel("Open", "pen"), onPress: openUrl }] : []),
      ],
    };
  }, [hints, info, label, language, openUrl, showHint, sourceLabel, url]);

  usePaneFooter(registrationId, () => footer, [footer]);

  return openUrl;
}
