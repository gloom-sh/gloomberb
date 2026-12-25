/**
 * The help card for one function, opened by `HELP <fn>` in the command bar and F1 on a focused pane:
 * what it answers, how to type it, the keys that matter in its pane, how fresh its data is on each plan, its Bloomberg equivalent and its docs entry.
 */
import { useEffect, useRef, type ReactNode } from "react";
import { usePlanAccess, type CloudTier } from "../../../../api-client/plan-access";
import { freshnessByPlan, functionDocsUrl, type FunctionFreshness, type FunctionHelpKey } from "../../../../cli/pane-functions/function-help";
import { keyHintWords } from "../../../../components/ui/key-hint-words";
import { requestFeedbackDialog } from "../../../../components/feedback-dialog";
import { Button } from "../../../../components/ui/button";
import { ExternalLink } from "../../../../components/ui/external-link";
import { DOCS_PANE_TEMPLATE_ID } from "../../../../docs/content";
import { DialogFrame } from "../../../../components/ui/frame";
import { ShortcutHint } from "../../../../components/ui/shortcut-hint";
import { getPaneFooter } from "../../../../components/layout/pane/footer";
import { PANE_NAVIGATION_MENU_PREFIX } from "../../../../components/layout/pane/view-keys";
import { t, tc } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { helpText } from "./table-cells";
import { useViewport } from "../../../../react/input";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, TextAttributes, useRendererHost, useUiHost } from "../../../../ui";
import { useDialog, useDialogKeyboard, type AlertContext } from "../../../../ui/dialog";
import { getSharedRegistry } from "../../../registry";
import type { HelpFunction } from "./function-index";
import { displayWidth } from "../../../../utils/format";
import { logFailure } from "../../../../utils/log-failure";

export type FunctionHelpRequest =
  /** `inAppDocs: false` where DOCS cannot open (a popped-out window). */
  | { kind: "function"; fn: HelpFunction; inAppDocs?: boolean; paneId?: string }
  | { kind: "pane-keys"; title: string; keys: readonly FunctionHelpKey[] }
  /** `HELP HELP`: the feedback dialog, which is how people reach us. */
  | { kind: "support" };

type FunctionHelpListener = (request: FunctionHelpRequest) => void;

const listeners = new Set<FunctionHelpListener>();

/** Opens the card (or support) over whatever is on screen. False when no window hosts it. */
export function requestFunctionHelp(request: FunctionHelpRequest): boolean {
  if (listeners.size === 0) return false;
  for (const listener of listeners) listener(request);
  return true;
}

function paneNavigationHelpKeys(paneId: string): FunctionHelpKey[] {
  return (getPaneFooter(paneId)?.menu ?? []).flatMap((item): FunctionHelpKey[] => (
    item.type !== "divider" && item.id?.startsWith(PANE_NAVIGATION_MENU_PREFIX) && item.label && item.accelerator
      ? [{ key: item.accelerator, label: ` ${item.label}` }]
      : []
  ));
}

export function requestPaneNavigationHelp(paneId: string, title: string): boolean {
  const keys = paneNavigationHelpKeys(paneId);
  return keys.length > 0 && requestFunctionHelp({ kind: "pane-keys", title, keys });
}

/** Widest the card reads well; the terminal narrows it to the window. */
const CARD_WIDTH = 64;
/** Border plus padding the terminal dialog host draws around the content. */
const TERMINAL_DIALOG_CHROME = 6;
const LABEL_WIDTH = 11;
/** Below this many rows the longest card (three summary lines, an alias, two plans) no longer fits with its spacing. */
const COMPACT_BELOW_ROWS = 20;

function usageLines(fn: HelpFunction): readonly string[] {
  if (fn.help) return fn.help.usage;
  if (!fn.argPlaceholder) return [fn.code];
  const argument = `<${fn.argPlaceholder}>`;
  return fn.argOptional ? [fn.code, `${fn.code} ${argument}`] : [`${fn.code} ${argument}`];
}

function CardRow({ label, children }: { label: string; children: ReactNode }) {
  const colors = useThemeColors();
  return (
    <Box flexDirection="row">
      <Box width={LABEL_WIDTH} flexShrink={0}>
        <Text fg={colors.textDim}>{helpText(label)}</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1}>
        {children}
      </Box>
    </Box>
  );
}

function KeysRow({ keys }: { keys: readonly FunctionHelpKey[] }) {
  // In the terminal a wrapped line of keys follows the one before it: a gap there is two blank rows.
  useAppLanguage();
  const spacing = useUiHost().KeyHint ? { gap: 2 } : { columnGap: 2, rowGap: 0 };
  return (
    <Box flexDirection="row" flexWrap="wrap" {...spacing}>
      {keys.map((hint) => {
        const action = keyHintWords(hint);
        const words = tc("help-key:", action);
        const label = words === action ? hint.label : " " + words;
        return <ShortcutHint key={hint.key + hint.label} hotkey={hint.key} label={label} words={words} />;
      })}
    </Box>
  );
}

const PLAN_LABELS: Record<CloudTier, string> = { free: "Free", plus: "Plus", pro: "Pro" };

/** How fresh a function's data is on each plan, with the row the account's own plan reads marked. */
function FreshnessRows({ data, plan }: { data: FunctionFreshness; plan: CloudTier }) {
  const colors = useThemeColors();
  const rows = freshnessByPlan(data).map(({ plans, value }) => ({
    label: plans.map((name) => t(PLAN_LABELS[name])).join(", "),
    value,
    current: plans.includes(plan),
  }));
  if (rows.length === 1) {
    return <Text fg={colors.text} wrapText>{`${t(data.free)} · ${t("every plan")}`}</Text>;
  }
  const labelWidth = Math.max(...rows.map(({ label }) => displayWidth(label))) + 1;
  return (
    <>
      {rows.map(({ label, value, current }) => (
        <Box key={label} flexDirection="row">
          <Box width={labelWidth} flexShrink={0}>
            <Text fg={current ? colors.textBright : colors.textDim} attributes={current ? TextAttributes.BOLD : 0}>{label}</Text>
          </Box>
          <Box flexShrink={1}>
            <Text fg={current ? colors.text : colors.textDim} wrapText>
              {current ? `${t(value)} · ${t("your plan")}` : t(value)}
            </Text>
          </Box>
        </Box>
      ))}
    </>
  );
}

function FunctionHelpCard({ fn, dismiss, dialogId, width, compact = false, inAppDocs = true, keys }: AlertContext & {
  fn: HelpFunction;
  width: number;
  inAppDocs?: boolean;
  keys: readonly FunctionHelpKey[];
  /** A short terminal: no blank row between the summary and the rows. */
  compact?: boolean;
}) {
  const colors = useThemeColors();
  const rendererHost = useRendererHost();
  const access = usePlanAccess();
  const docsUrl = functionDocsUrl(fn.help?.docs ?? fn.code);
  const openDocs = (url: string = docsUrl) => {
    void rendererHost.openExternal(url);
    dismiss();
  };
  const readInApp = () => {
    getSharedRegistry()?.createPaneFromTemplate(DOCS_PANE_TEMPLATE_ID, { arg: fn.code });
    dismiss();
  };

  useDialogKeyboard((event) => {
    if (event.ctrl || event.alt || event.meta || event.super) return;
    const name = event.name ?? event.key;
    if (name !== "enter" && name !== "return") return;
    event.preventDefault();
    event.stopPropagation();
    if (inAppDocs) readInApp();
    else openDocs();
  }, { scope: dialogId });

  useAppLanguage();
  const help = fn.help;
  return (
    <DialogFrame title={`${fn.code} · ${t(fn.name)}`} onClose={dismiss}>
      <Box flexDirection="column" width={width} gap={compact ? 0 : 1}>
        <Text fg={colors.text} wrapText width={width}>{t(help?.summary ?? fn.description)}</Text>
        <Box flexDirection="column">
          <CardRow label="Usage">
            {usageLines(fn).map((line) => <Text key={line} fg={colors.textBright}>{line}</Text>)}
            {fn.aliases.length > 0 && <Text fg={colors.textDim}>{`${helpText("also")} ${fn.aliases.join(", ")}`}</Text>}
          </CardRow>
          {keys.length > 0 && (
            <CardRow label="Keys">
              <KeysRow keys={keys} />
            </CardRow>
          )}
          {help?.data && (
            <CardRow label="Data">
              <FreshnessRows data={help.data} plan={access.tier} />
            </CardRow>
          )}
          {help && help.bloomberg.length > 0 && (
            <CardRow label="Bloomberg">
              <Text fg={colors.text}>{help.bloomberg.join(", ")}</Text>
            </CardRow>
          )}
          <CardRow label="Docs">
            {inAppDocs && (
              <Box flexDirection="row">
                <Button label="Read in Docs" shortcut="Enter" compact onPress={readInApp} stopPropagation />
              </Box>
            )}
            <ExternalLink url={docsUrl} label={docsUrl.replace(/^https:\/\//, "")} onOpen={openDocs} />
          </CardRow>
        </Box>
      </Box>
    </DialogFrame>
  );
}

/**
 * Opens what `requestFunctionHelp` asks for. `closeCommandBar` runs first so
 * a card asked for from the bar replaces it rather than sitting under it.
 */
export function useFunctionHelpHost({ closeCommandBar }: { closeCommandBar: () => void }): void {
  const dialog = useDialog();
  const viewport = useViewport();
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const closeCommandBarRef = useRef(closeCommandBar);
  closeCommandBarRef.current = closeCommandBar;
  const openRef = useRef(false);

  useEffect(() => {
    const open = (request: FunctionHelpRequest) => {
      closeCommandBarRef.current();
      if (request.kind === "support") {
        requestFeedbackDialog();
        return;
      }
      if (openRef.current) return;
      openRef.current = true;
      const keys = request.kind === "pane-keys" ? request.keys : [
        ...(request.paneId ? paneNavigationHelpKeys(request.paneId) : []),
        ...(request.fn.help?.keys ?? []).filter((key) => !request.paneId || key.key !== "h/l"),
      ];
      const width = Math.max(30, Math.min(CARD_WIDTH, viewportRef.current.width - TERMINAL_DIALOG_CHROME - 4));
      const compact = viewportRef.current.height < COMPACT_BELOW_ROWS;
      void dialog.alert({
        closeOnClickOutside: true,
        // The terminal host defaults to 60 columns; the desktop sizes to the content.
        style: { width: width + TERMINAL_DIALOG_CHROME, ...(compact ? { paddingY: 0 } : {}) },
        content: (context: AlertContext) => request.kind === "pane-keys" ? (
          <DialogFrame title={request.title} onClose={context.dismiss}>
            <Box width={width}><KeysRow keys={keys} /></Box>
          </DialogFrame>
        ) : <FunctionHelpCard {...context} fn={request.fn} width={width} compact={compact} inAppDocs={request.inAppDocs !== false} keys={keys} />,
      }).catch(logFailure("help.function-card", "Open function help card failed")).finally(() => {
        openRef.current = false;
      });
    };
    listeners.add(open);
    return () => {
      listeners.delete(open);
    };
  }, [dialog]);
}
