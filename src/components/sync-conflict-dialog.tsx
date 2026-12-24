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
import { formatShortDate } from "../utils/datetime-format";
import { wrapTextLines } from "../utils/text-wrap";
import { logFailure } from "../utils/log-failure";
import { Button, terminalButtonColumns } from "./ui/button";
import { DialogActions } from "./ui/dialog-actions";
import { DialogFrame, fitDialogWidth } from "./ui/frame";
import { lotReviewKey } from "./sync-conflict-keys";

const DIALOG_WIDTH = 74;
const MAX_SHOWN_LOTS = 6;

type DialogOutcome =
  | { kind: "resolve"; choices: Record<string, ManualLotConflictChoice> }
  | { kind: "dismiss" }
  | { kind: "superseded" };

const exact = new Intl.NumberFormat("en-US", { maximumFractionDigits: 12 });

/** A lot with everything that can tell it from another, its figures unrounded. */
function lotLine(lot: TickerPosition): string {
  const { avgCost, currency = "", dateAcquired, costFxRate, costFxCurrency, costFxSource, costFxDate } = lot;
  const shares = exact.format(lot.shares);
  const price = avgCost === undefined ? "" : exact.format(avgCost);
  const cost = !price ? ""
    : lot.priceBasis === "percent-of-par" ? `${price}% par`
      : lot.priceBasis === "per-unit" ? tf("{price} per unit", { price })
        : lot.priceBasis === "points" ? tf("{price} points", { price })
          : lot.priceBasis === "thirty-seconds" ? tf("{price} in 32nds", { price }) : price;
  const day = (value: string) => formatShortDate(value, { utc: true, fallback: value });
  const source = costFxSource === "manual" ? t("by hand")
    : costFxSource === "blended" ? t("blended")
      : costFxDate ? tf("{date} close", { date: day(costFxDate) }) : "";
  return [
    [lot.side === "short" ? tf("short {shares}", { shares }) : shares, cost && `@ ${cost}`, currency].filter(Boolean).join(" "),
    ...dateAcquired ? [day(dateAcquired)] : [],
    ...costFxRate != null && costFxCurrency
      ? [tf("FX {rate} {into} per {from}", { rate: exact.format(costFxRate), into: costFxCurrency, from: currency }) + (source && ` (${source})`)]
      : [],
  ].join(" · ");
}

const EXPLANATIONS: Record<ManualLotConflictScope["kind"], string> = {
  "concurrent-edit": "Both devices changed these lots since the last sync.",
  "untracked-diverged": "This device and the cloud hold different lots and have not synced before.",
  "removed-portfolio": "This portfolio was deleted on another device. Keep this device keeps it with these lots.",
};

interface ManualLotConflictDialogProps extends PromptContext<DialogOutcome> {
  conflict: ManualLotConflict;
}

function ManualLotConflictDialog({ resolve, conflict }: ManualLotConflictDialogProps) {
  const colors = useThemeColors();
  const desktop = useUiHost().kind === "desktop-web";
  const viewport = useViewport();
  const terminalWidth = Math.max(1, Math.min(DIALOG_WIDTH, viewport.width - 8));
  const scroll = useRef<ScrollBoxRenderable>(null);
  const openedAt = useRef(Date.now());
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
    const key = lotReviewKey(event, Date.now() - openedAt.current);
    if (key === null) return;
    event.preventDefault();
    if (key === "later") dismiss();
    else if (key === "show-all") {
      if (expandable) toggle();
    } else if (typeof key === "object") {
      const box = scroll.current;
      const lines = key.pages ? Math.max(1, (box?.viewport?.height ?? 2) - 1) : 1;
      box?.scrollTo(Math.max(0, box.scrollTop + key.scroll * lines));
    } else if (key !== "ignored") choose(key);
  });

  const title = conflict.scopes.length > 1
    ? tf("Sync conflict ({current} of {total})", { current: step + 1, total: conflict.scopes.length })
    : t("Sync conflict");
  const heading = `${scope.ticker} · ${scope.portfolioName}`;
  const explanation = t(EXPLANATIONS[scope.kind]);
  const sections = lists.map(({ label, lots }) => ({
    label: `${label} (${lots.length})`,
    lines: lots.length ? (expanded ? lots : lots.slice(0, MAX_SHOWN_LOTS)).map(lotLine) : [t("No lots")],
  }));
  const rows = (line: string) => wrapTextLines(line, Math.max(1, terminalWidth - 2)).length;
  const contentRows = desktop ? 0 : rows(heading) + rows(explanation)
    + sections.reduce((total, section) => total + 2 + section.lines.reduce((n, line) => n + rows(line), 0), 0);
  const actions = [
    { label: "Keep this device", shortcut: "K", onPress: () => choose("keep-local") },
    { label: "Use cloud", shortcut: "C", onPress: () => choose("use-cloud") },
    ...(combined ? [{ label: "Keep both", shortcut: "B", onPress: () => choose("keep-both") }] : []),
    { label: "Review later", shortcut: "Esc", onPress: dismiss },
  ];
  // A row of buttons that wraps leaves a blank row over its next one.
  let [actionRows, column] = [1, 0];
  for (const action of actions) {
    const columns = terminalButtonColumns(action);
    if (column > 0 && column + 1 + columns > terminalWidth) [actionRows, column] = [actionRows + 2, 0];
    column += (column > 0 ? 1 : 0) + columns;
  }
  const availableRows = Math.max(1, viewport.height - 9 - actionRows - (expandable ? 1 : 0));

  return (
    <Box flexDirection="column" {...(desktop
      ? { style: { width: fitDialogWidth(DIALOG_WIDTH), maxHeight: "calc(100vh - 64px)" } }
      : { width: terminalWidth })}>
      <DialogFrame title={title} onClose={desktop ? dismiss : undefined} shrinkable>
        <ScrollBox ref={scroll} scrollY focusable={false}
          {...(desktop ? { style: { overflowX: "hidden" } } : { height: Math.min(contentRows, availableRows) })}>
          <Box flexDirection="column" flexShrink={0}>
            <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapText>{heading}</Text>
            <Text fg={colors.text} wrapText>{explanation}</Text>
            {sections.map(({ label, lines }) => (
              <Box key={label} flexDirection="column" marginTop={1} flexShrink={0}>
                <Text fg={colors.textDim}>{label}</Text>
                {lines.map((line, index) => (
                  <Text key={index} fg={colors.text} wrapText selectable>{line}</Text>
                ))}
              </Box>
            ))}
          </Box>
        </ScrollBox>
        <Box height={1} flexShrink={0} />
        {expandable && (
          <Box flexDirection="row" flexShrink={0}>
            <Button label={expanded ? "Show fewer lots" : "Show all lots"} shortcut="E"
              expanded={expanded} variant="plain" compact onPress={toggle} />
          </Box>
        )}
        <DialogActions wrap>
          {actions.map((action, index) => (
            <Button key={action.shortcut} {...action} variant={index === 0 ? "primary" : "secondary"} />
          ))}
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
      if (result.reason === "stale" || result.reason === "invalid-choice") {
        toast.info(t("These lots changed before your choice was applied. Choose again."));
      } else if (result.reason === "unavailable") {
        toast.error(t("Sync is unavailable. Reconnect, then choose again from the status bar."));
      } else if (result.reason === "sync-failed") {
        toast.error(t("Sync did not finish. If the status bar still shows the conflict, choose again."));
      }
    }).catch((error) => {
      if (openConflictIdRef.current === conflictId) openConflictIdRef.current = null;
      logFailure("sync.conflict-dialog", "Open manual lot conflict dialog failed")(error);
      cloudSyncController.dismissManualLotConflict(conflictId);
    });
  }, [conflict, dialog, toast]);

  return null;
}
