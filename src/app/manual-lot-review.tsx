import { useEffect, useRef, useSyncExternalStore } from "react";
import { Button } from "../components/ui/button";
import { DialogActions } from "../components/ui/dialog-actions";
import { DialogFrame, fitDialogWidth } from "../components/ui/frame";
import { t, tf } from "../i18n";
import { useViewport } from "../react/input";
import { cloudSyncController } from "../sync/controller";
import type { ManualLotConflict, ManualLotSide } from "../sync/types";
import { useThemeColors } from "../theme/theme-context";
import type { Portfolio, TickerPosition } from "../types/ticker";
import { Box, ScrollBox, Text, useUiCapabilities, type ScrollBoxRenderable } from "../ui";
import { useDialog, useDialogKeyboard, type PromptContext } from "../ui/dialog";
import { useToastHost } from "../ui/toast";
import { isPlainKey } from "../utils/keyboard";
import { logFailure } from "../utils/log-failure";
import { plainUntrustedLine } from "../utils/untrusted-text";

function describeLot(lot: TickerPosition): string {
  return plainUntrustedLine([
    lot.side === "short" ? -Math.abs(lot.shares) : lot.shares,
    lot.avgCost == null ? "" : `@ ${lot.avgCost} ${lot.currency ?? ""}`,
    lot.priceBasis,
    lot.multiplier ? `× ${lot.multiplier}` : "",
    lot.dateAcquired,
    lot.costFxRate ? `FX ${lot.costFxRate} ${lot.costFxCurrency}` : "",
  ].filter((part) => part !== "" && part != null).join(" "));
}

const subscribe = (listener: () => void) => cloudSyncController.subscribe(listener);
const pending = () => cloudSyncController.getManualLotConflict();

function LotComparison({ conflict, title, resolve, dismiss }: PromptContext<ManualLotSide> & {
  conflict: ManualLotConflict;
  title: string;
}) {
  const colors = useThemeColors();
  const viewport = useViewport();
  const { nativePaneChrome } = useUiCapabilities();
  const scroll = useRef<ScrollBoxRenderable | null>(null);
  const current = useSyncExternalStore(subscribe, pending);
  useEffect(() => {
    if (current !== conflict) dismiss();
  }, [conflict, current, dismiss]);
  useDialogKeyboard((event) => {
    event.stopPropagation();
    if (event.name === "escape") dismiss();
    else if (isPlainKey(event, "l")) resolve("local");
    else if (isPlainKey(event, "c")) resolve("pulled");
    else if (scroll.current && (event.name === "up" || event.name === "down")) {
      scroll.current.scrollTo(Math.max(0, scroll.current.scrollTop + (event.name === "up" ? -1 : 1)));
    }
  });
  const group = (label: string, lots: TickerPosition[]) => (
    <Box flexDirection="column" flexShrink={0}>
      <Text fg={colors.textBright}>{label}</Text>
      {lots.length ? lots.map((lot, index) => <Text key={index} wrapText fg={colors.text}>{describeLot(lot)}</Text>)
        : <Text fg={colors.textDim}>{t("No manual lots")}</Text>}
    </Box>
  );
  const aliases = conflict.listings?.map(plainUntrustedLine);
  const rows = conflict.local.length + conflict.pulled.length + 4;
  return (
    <Box flexDirection="column" {...nativePaneChrome ? { style: { width: fitDialogWidth(64) }, maxHeight: "calc(100vh - 50px)" } : {}}>
      <DialogFrame title={title} subtitle={t("The selected manual lots will replace the other copy.")}
        footer={aliases ? t("L keep first · C keep second · ↑↓ scroll · Esc close") : t("L keep local · C keep cloud · ↑↓ scroll · Esc close")} desktopFooter={null} onClose={dismiss} shrinkable>
        <ScrollBox ref={scroll} scrollY focusable={false}
          {...nativePaneChrome ? { style: { overflowX: "hidden" } } : { height: Math.max(2, Math.min(rows, viewport.height - 15)) }}>
          {group(aliases?.[0] ?? t("This device"), conflict.local)}
          {group(aliases?.[1] ?? t("Cloud"), conflict.pulled)}
        </ScrollBox>
        <DialogActions wrap>
          <Button label={aliases ? tf("Keep {ticker}", { ticker: aliases[0]! }) : t("Keep local")} variant="secondary" desktopShortcut="L" onPress={() => resolve("local")} />
          <Button label={aliases ? tf("Keep {ticker}", { ticker: aliases[1]! }) : t("Keep cloud")} variant="secondary" desktopShortcut="C" onPress={() => resolve("pulled")} />
        </DialogActions>
      </DialogFrame>
    </Box>
  );
}

/** A pull never waits on a dialog. Reoffer review if a notification was
 * dismissed or crowded out, and retire it when the two copies agree. */
export function useManualLotReview(enabled: boolean, portfolios: readonly Portfolio[]): void {
  const toast = useToastHost();
  const dialog = useDialog();
  const conflict = useSyncExternalStore(subscribe, pending);
  const portfolio = portfolios.find((entry) => entry.id === conflict?.portfolioId)?.name ?? conflict?.portfolioId;
  useEffect(() => {
    if (!enabled || !conflict) return;
    const title = tf("Review {ticker} in {portfolio}", { ticker: plainUntrustedLine(conflict.ticker), portfolio: plainUntrustedLine(portfolio || conflict.portfolioId) });
    let active = true;
    let reviewing = false;
    let id: string | number | undefined;
    const dismiss = () => {
      if (id != null) toast.dismiss(id);
      id = undefined;
    };
    const offer = () => {
      if (!active || reviewing) return;
      dismiss();
      id = toast.error(t("Sync paused. Choose which manual lots to keep."), {
        title, duration: 0,
        action: {
          label: t("Review lots"),
          onClick: () => review().catch(logFailure("sync", "Could not open lot review")),
        },
      });
    };
    async function review() {
      if (!active || reviewing || !conflict) return;
      reviewing = true;
      dismiss();
      try {
        const answer = await dialog.prompt<ManualLotSide>({
          size: "large",
          content: (context) => <LotComparison {...context} title={title} conflict={conflict} />,
        });
        if (active && answer) cloudSyncController.resolveManualLots(conflict, answer);
      } finally {
        reviewing = false;
        if (pending() === conflict) offer();
      }
    }
    offer();
    const reminder = setInterval(offer, 60_000);
    return () => {
      active = false;
      clearInterval(reminder);
      dismiss();
    };
  }, [conflict, dialog, enabled, portfolio, toast]);
}
