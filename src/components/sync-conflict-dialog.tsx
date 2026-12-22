import { useEffect, useRef, useState } from "react";
import { Box, ScrollBox, type ScrollBoxRenderable, Text, TextAttributes, useUiHost } from "../ui";
import { useViewport } from "../react/input";
import { type PromptContext, useDialog, useDialogKeyboard } from "../ui/dialog";
import { useToastHost } from "../ui/toast";
import { useThemeColors } from "../theme/theme-context";
import { t, tf } from "../i18n";
import { cloudSyncController } from "../sync/controller";
import { useManualLotConflict } from "../sync/react";
import type {
  ManualLotConflict,
  ManualLotConflictChoice,
  ManualLotConflictScope,
} from "../sync/manual-lot-conflicts";
import type { TickerPosition } from "../types/ticker";
import { wrapTextLines } from "../utils/text-wrap";
import { logFailure } from "../utils/log-failure";
import { Button } from "./ui/button";
import { DialogActions } from "./ui/dialog-actions";
import { DialogFrame, fitDialogWidth } from "./ui/frame";

const DIALOG_WIDTH = 74;
const MAX_SHOWN_LOTS = 6;

type DialogOutcome =
  | { kind: "resolve"; choices: Record<string, ManualLotConflictChoice> }
  | { kind: "dismiss" }
  | { kind: "superseded" };

function formatLotLine(lot: TickerPosition): string {
  const parts: string[] = [];
  if (lot.side === "short") parts.push(t("short"));
  parts.push(tf("{shares} sh", { shares: lot.shares }));
  if (lot.avgCost !== undefined) {
    parts.push(`@ ${lot.avgCost}${lot.currency ? ` ${lot.currency}` : ""}`);
  } else if (lot.currency) {
    parts.push(`(${lot.currency})`);
  }
  if (lot.priceBasis) {
    const basis = {
      "per-unit": t("per unit"), "percent-of-par": t("% of par"),
      points: t("points"), "thirty-seconds": t("32nds"),
    };
    parts.push(`[${basis[lot.priceBasis]}]`);
  }
  if (lot.dateAcquired) parts.push(lot.dateAcquired);
  if (lot.costFxRate != null && lot.costFxCurrency) {
    parts.push(`FX ${lot.costFxRate} ${lot.costFxCurrency}`);
    if (lot.costFxSource) parts.push(lot.costFxSource);
    if (lot.costFxDate) parts.push(lot.costFxDate);
  }
  return parts.join(" ");
}

function scopeExplanation(scope: ManualLotConflictScope): string {
  if (scope.kind === "removed-portfolio") return t("This portfolio was removed on another device.");
  if (scope.kind === "untracked-diverged") return t("These lots differ and have no shared sync history.");
  return t("Both devices changed these lots since the last sync.");
}

interface ManualLotConflictDialogProps extends PromptContext<DialogOutcome> {
  conflict: ManualLotConflict;
}

function ManualLotConflictDialog({ resolve, conflict }: ManualLotConflictDialogProps) {
  const colors = useThemeColors();
  const desktop = useUiHost().kind === "desktop-web";
  const viewport = useViewport();
  const terminalWidth = Math.max(1, Math.min(DIALOG_WIDTH, viewport.width - 8));
  const scroll = useRef<ScrollBoxRenderable>(null);
  const [expanded, setExpanded] = useState(false);
  const liveConflict = useManualLotConflict();
  const [step, setStep] = useState(0);
  const [picked, setPicked] = useState<Record<string, ManualLotConflictChoice>>({});

  // Auto-close immediately if local edits, a newer pull, or an account switch superseded this conflict.
  useEffect(() => {
    if (!liveConflict || liveConflict.id !== conflict.id) {
      resolve({ kind: "superseded" });
    }
  }, [conflict.id, liveConflict, resolve]);

  const scope = conflict.scopes[Math.min(step, conflict.scopes.length - 1)]!;
  const combined = scope.choices.includes("keep-both") ? scope.resultLots["keep-both"] : undefined;
  const lists = [
    { label: t("This device"), lots: scope.resultLots["keep-local"] },
    { label: t("Cloud"), lots: scope.resultLots["use-cloud"] },
    ...(combined ? [{ label: t("Keep both"), lots: combined }] : []),
  ];
  const expandable = lists.some(({ lots }) => lots.length > MAX_SHOWN_LOTS);
  const toggle = () => {
    setExpanded(value => !value);
    scroll.current?.scrollTo(0);
  };

  const choose = (choice: ManualLotConflictChoice) => {
    if (!scope.choices.includes(choice)) return;
    const next = { ...picked, [scope.id]: choice };
    if (step + 1 < conflict.scopes.length) {
      setExpanded(false);
      scroll.current?.scrollTo(0);
      setPicked(next);
      setStep(step + 1);
      return;
    }
    resolve({ kind: "resolve", choices: next });
  };

  const dismiss = () => resolve({ kind: "dismiss" });

  useDialogKeyboard((event) => {
    event.stopPropagation();
    event.preventDefault();
    const key = event.name?.toLowerCase();
    if (key === "escape") {
      dismiss();
    } else if (key === "k") {
      choose("keep-local");
    } else if (key === "c") {
      choose("use-cloud");
    } else if (key === "b" && combined) {
      choose("keep-both");
    } else if (key === "e" && expandable) {
      toggle();
    } else if (scroll.current) {
      const box = scroll.current;
      const page = Math.max(1, (box.viewport?.height ?? 2) - 1);
      const delta = key === "up" ? -1 : key === "down" ? 1 : key === "pageup" ? -page : key === "pagedown" ? page : 0;
      if (delta) box.scrollTo(Math.max(0, box.scrollTop + delta));
    }
  });

  const portfolioLabel = scope.portfolioName !== scope.portfolioId
    ? `${scope.portfolioName} (${scope.portfolioId})`
    : scope.portfolioName;
  const title = conflict.scopes.length > 1
    ? tf("Sync Conflict ({current}/{total})", { current: step + 1, total: conflict.scopes.length })
    : t("Sync Conflict");
  const heading = `${scope.ticker} · ${portfolioLabel}`;
  const explanation = scopeExplanation(scope);
  const note = scope.kind === "removed-portfolio"
    ? t("Choose Keep this device to retain these lots in a standalone portfolio.") : null;
  const sections = lists.map(({ label, lots }) => ({
    label: tf("{label} ({count})", { label, count: lots.length }),
    lines: lots.length ? (expanded ? lots : lots.slice(0, MAX_SHOWN_LOTS)).map(formatLotLine) : [t("No lots")],
  }));
  const rows = (line: string) => wrapTextLines(line, Math.max(1, terminalWidth - 2)).length;
  const contentRows = desktop ? 0 : rows(heading) + rows(explanation) + (note ? rows(note) : 0)
    + sections.reduce((total, section) => total + 2 + section.lines.reduce((n, line) => n + rows(line), 0), 0);
  const availableRows = Math.max(1, viewport.height - 10 - (expandable ? 1 : 0) - (terminalWidth < 70 ? 2 : 0));

  return (
    <Box flexDirection="column" {...(desktop
      ? { style: { width: fitDialogWidth(DIALOG_WIDTH), maxHeight: "calc(100vh - 64px)" } }
      : { width: terminalWidth })}>
      <DialogFrame title={title} onClose={dismiss} shrinkable>
        <ScrollBox ref={scroll} scrollY focusable={false}
          {...(desktop ? { style: { overflowX: "hidden" } } : { height: Math.min(contentRows, availableRows) })}>
          <Box flexDirection="column" flexShrink={0}>
            <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapText>{heading}</Text>
            <Text fg={colors.textMuted} wrapText>{explanation}</Text>
            {note && <Text fg={colors.textMuted} wrapText>{note}</Text>}
            {sections.map(({ label, lines }) => (
              <Box key={label} flexDirection="column" marginTop={1} flexShrink={0}>
                <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{label}</Text>
                {lines.map((line, index) => (
                  <Text key={index} fg={colors.text} wrapText>{line}</Text>
                ))}
              </Box>
            ))}
          </Box>
        </ScrollBox>
        <Box height={1} flexShrink={0} />
        {expandable && (
          <Box flexDirection="row" flexShrink={0}>
            <Button label={expanded ? t("Show fewer lots") : t("Show all lots")} shortcut="E"
              expanded={expanded} variant="plain" compact onPress={toggle} />
          </Box>
        )}
        <DialogActions wrap>
          <Button
            label={t("Keep this device")}
            variant="primary"
            shortcut="K"
            onPress={() => choose("keep-local")}
          />
          <Button
            label={t("Use cloud")}
            variant="secondary"
            shortcut="C"
            onPress={() => choose("use-cloud")}
          />
          {combined && (
            <Button
              label={t("Keep both")}
              variant="secondary"
              shortcut="B"
              onPress={() => choose("keep-both")}
            />
          )}
          <Button
            label={t("Review later")}
            variant="secondary"
            shortcut="Esc"
            onPress={dismiss}
          />
        </DialogActions>
      </DialogFrame>
    </Box>
  );
}

/** Always-mounted host that opens the scoped manual-lot conflict prompt when Cloud sync pauses on a conflict. */
export function ManualLotConflictDialogHost() {
  const dialog = useDialog();
  const toast = useToastHost();
  const conflict = useManualLotConflict();
  const openConflictIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!conflict || conflict.dismissed) return;
    if (openConflictIdRef.current === conflict.id) return;
    openConflictIdRef.current = conflict.id;
    const conflictId = conflict.id;

    void dialog.prompt<DialogOutcome>({
      size: "large",
      closeOnClickOutside: false,
      closeOnEscape: true,
      content: (context) => <ManualLotConflictDialog {...context} conflict={conflict} />,
    }).then(async (outcome) => {
      if (openConflictIdRef.current === conflictId) openConflictIdRef.current = null;
      if (!outcome || outcome.kind === "dismiss") {
        cloudSyncController.dismissManualLotConflict(conflictId);
        return;
      }
      if (outcome.kind === "superseded") return;
      const result = await cloudSyncController.resolveManualLotConflict(conflictId, outcome.choices);
      if (result.ok) {
        toast.success(t("Sync conflict resolved."));
        return;
      }
      if (result.reason === "stale") {
        toast.info(t("Holdings changed before applying your choice. Review the updated state."));
      } else if (result.reason === "unavailable") {
        toast.error(t("Sync is unavailable. Reconnect and review the conflict again."));
      } else if (result.reason === "invalid-choice") {
        toast.error(t("That choice is unavailable. Review the conflict and choose again."));
      } else if (result.reason === "sync-failed") {
        toast.error(t("Could not finish syncing the conflict choice. Your holdings were kept."));
      }
    }).catch((error) => {
      if (openConflictIdRef.current === conflictId) openConflictIdRef.current = null;
      logFailure("sync.conflict-dialog", "Open manual lot conflict dialog failed")(error);
      cloudSyncController.dismissManualLotConflict(conflictId);
    });
  }, [conflict, dialog, toast]);

  return null;
}
