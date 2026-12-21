import { useEffect, useRef, useState } from "react";
import { Box, Text, useUiHost } from "../ui";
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
import { logFailure } from "../utils/log-failure";
import { Button } from "./ui/button";
import { DialogActions } from "./ui/dialog-actions";
import { DialogFrame, fitDialogWidth } from "./ui/frame";

const DIALOG_WIDTH = 64;
const MAX_SHOWN_LOTS = 6;

type DialogOutcome =
  | { kind: "resolve"; choices: Record<string, ManualLotConflictChoice> }
  | { kind: "dismiss" }
  | { kind: "superseded" };

function formatLotLine(lot: TickerPosition): string {
  const parts: string[] = [];
  if (lot.side === "short") parts.push("short");
  parts.push(`${lot.shares} sh`);
  if (lot.avgCost !== undefined) {
    parts.push(`@ ${lot.avgCost}${lot.currency ? ` ${lot.currency}` : ""}`);
  } else if (lot.currency) {
    parts.push(`(${lot.currency})`);
  }
  if (lot.priceBasis) parts.push(`[${lot.priceBasis}]`);
  if (lot.dateAcquired) parts.push(lot.dateAcquired);
  if (lot.costFxRate != null && lot.costFxCurrency) {
    const origin = lot.costFxSource ? ` ${lot.costFxSource}` : "";
    parts.push(`FX ${lot.costFxRate} ${lot.costFxCurrency}${origin}`);
  }
  return parts.join(" ");
}

function summarizeLotList(lots: readonly TickerPosition[], emptyLabel: string): string[] {
  if (lots.length === 0) return [emptyLabel];
  const shown = lots.slice(0, MAX_SHOWN_LOTS).map((lot) => `• ${formatLotLine(lot)}`);
  if (lots.length > MAX_SHOWN_LOTS) {
    shown.push(tf("… and {count} more", { count: lots.length - MAX_SHOWN_LOTS }));
  }
  return shown;
}

function scopeExplanation(scope: ManualLotConflictScope): string {
  if (scope.kind === "removed-portfolio") {
    return t("Another device removed this broker profile, while this device holds unsynced manual lots in it.");
  }
  if (scope.kind === "untracked-diverged") {
    return t("Both devices hold different manual lots for this listing with no shared sync history.");
  }
  return t("Both devices changed manual lots for this listing since the last synced copy.");
}

function choiceExplanation(scope: ManualLotConflictScope): string[] {
  const lines: string[] = [];
  if (scope.kind === "removed-portfolio") {
    lines.push(t("Keep this device: keeps these manual lots in a standalone portfolio and removes the broker profile and imports."));
    lines.push(t("Use cloud: removes the broker profile, its imports, and these manual lots."));
  } else {
    lines.push(tf("Keep this device: keeps this device's {count} lot(s) and replaces cloud.", { count: scope.localLots.length }));
    lines.push(tf("Use cloud: adopts cloud's {count} lot(s) for this listing.", { count: scope.cloudLots.length }));
    if (scope.choices.includes("keep-both") && scope.combinedLots) {
      lines.push(tf("Keep both: combines both sides into {count} lot(s).", { count: scope.combinedLots.length }));
    }
  }
  return lines;
}

interface ManualLotConflictDialogProps extends PromptContext<DialogOutcome> {
  conflict: ManualLotConflict;
}

function ManualLotConflictDialog({ resolve, conflict }: ManualLotConflictDialogProps) {
  const colors = useThemeColors();
  const desktop = useUiHost().kind === "desktop-web";
  const { width: viewportWidth } = useViewport();
  const terminalWidth = Math.max(32, Math.min(DIALOG_WIDTH, viewportWidth - 8));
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
  const hasKeepBoth = scope.choices.includes("keep-both") && !!scope.combinedLots;

  const choose = (choice: ManualLotConflictChoice) => {
    if (!scope.choices.includes(choice)) return;
    const next = { ...picked, [scope.id]: choice };
    if (step + 1 < conflict.scopes.length) {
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
    } else if (key === "b" && hasKeepBoth) {
      choose("keep-both");
    }
  });

  const portfolioLabel = scope.portfolioName !== scope.portfolioId
    ? `${scope.portfolioName} (${scope.portfolioId})`
    : scope.portfolioName;
  const title = conflict.scopes.length > 1
    ? tf("Sync Conflict ({current}/{total})", { current: step + 1, total: conflict.scopes.length })
    : t("Sync Conflict");
  const footer = hasKeepBoth
    ? t("K keep this device · C use cloud · B keep both · Esc review later")
    : t("K keep this device · C use cloud · Esc review later");

  const localLines = summarizeLotList(scope.localLots, t("None (deleted)"));
  const cloudLines = summarizeLotList(
    scope.cloudLots,
    scope.kind === "removed-portfolio" ? t("Removed with broker profile") : t("None (deleted)"),
  );
  const explanations = choiceExplanation(scope);

  return (
    <DialogFrame title={title} footer={footer} desktopFooter={null} onClose={dismiss}>
      <Box flexDirection="column" {...(desktop ? { style: { width: fitDialogWidth(DIALOG_WIDTH) } } : { width: terminalWidth })}>
        <Text fg={colors.textBright} wrapText>{`${scope.ticker} · ${portfolioLabel}`}</Text>
        <Box height={1} />
        <Text fg={colors.text} wrapText>{scopeExplanation(scope)}</Text>
        <Box height={1} />
        <Text fg={colors.textDim}>{t("This device (held):")}</Text>
        {localLines.map((line, index) => (
          <Text key={`local-${index}`} fg={colors.text} wrapText>{`  ${line}`}</Text>
        ))}
        <Box height={1} />
        <Text fg={colors.textDim}>{t("Cloud (incoming):")}</Text>
        {cloudLines.map((line, index) => (
          <Text key={`cloud-${index}`} fg={colors.text} wrapText>{`  ${line}`}</Text>
        ))}
        <Box height={1} />
        {explanations.map((line, index) => (
          <Text key={`explain-${index}`} fg={colors.textDim} wrapText>{line}</Text>
        ))}
        <Box height={1} />
        <DialogActions wrap>
          <Button
            label={t("Keep this device")}
            variant="primary"
            desktopShortcut="k"
            onPress={() => choose("keep-local")}
          />
          <Button
            label={t("Use cloud")}
            variant="secondary"
            desktopShortcut="c"
            onPress={() => choose("use-cloud")}
          />
          {hasKeepBoth && (
            <Button
              label={t("Keep both")}
              variant="secondary"
              desktopShortcut="b"
              onPress={() => choose("keep-both")}
            />
          )}
          <Button
            label={t("Review later")}
            variant="secondary"
            desktopShortcut="Esc"
            onPress={dismiss}
          />
        </DialogActions>
      </Box>
    </DialogFrame>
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
