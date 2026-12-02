/**
 * The help card for one function, opened by `HELP <fn>` in the command bar
 * and F1 on a focused pane: what it answers, how to type it, the keys that
 * matter in its pane, how fresh its data is on each plan, its Bloomberg
 * equivalent and its docs entry. Enter reads the entry in DOCS, inside the
 * app; the link beside it is the same entry on gloom.sh, in the browser. A
 * popped-out window cannot open a pane, so there Enter opens the link. Esc,
 * the close button or a click outside closes it.
 *
 * `useFunctionHelpHost` is mounted with the app's global shortcuts for the
 * life of the window and owns the dialog; `requestFunctionHelp` lets the
 * command bar and F1 open it.
 */
import { useEffect, useRef, type ReactNode } from "react";
import { usePlanAccess, type CloudTier } from "../../../api-client/plan-access";
import { functionDocsUrl, type FunctionFreshness, type FunctionHelpKey } from "../../../cli/pane-functions/function-help";
import { keyHintWords } from "../../../components/ui/key-hint-words";
import { requestFeedbackDialog } from "../../../components/feedback-dialog";
import { Button } from "../../../components/ui/button";
import { ExternalLink } from "../../../components/ui/external-link";
import { DOCS_PANE_TEMPLATE_ID } from "../../../docs/content";
import { DialogFrame } from "../../../components/ui/frame";
import { ShortcutHint } from "../../../components/ui/shortcut-hint";
import { t } from "../../../i18n";
import { useViewport } from "../../../react/input";
import { useThemeColors } from "../../../theme/theme-context";
import { Box, Text, TextAttributes, useRendererHost, useUiHost } from "../../../ui";
import { useDialog, useDialogKeyboard, type AlertContext } from "../../../ui/dialog";
import { getSharedRegistry } from "../../registry";
import type { HelpFunction } from "./function-index";
import { logFailure } from "../../../utils/log-failure";

export type FunctionHelpRequest =
  /** `inAppDocs: false` where DOCS cannot open (a popped-out window). */
  | { kind: "function"; fn: HelpFunction; inAppDocs?: boolean }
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
        <Text fg={colors.textDim}>{t(label)}</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1}>
        {children}
      </Box>
    </Box>
  );
}

function KeysRow({ keys }: { keys: readonly FunctionHelpKey[] }) {
  // In the terminal a wrapped line of keys follows the one before it: a gap there is two blank rows.
  const spacing = useUiHost().KeyHint ? { gap: 2 } : { columnGap: 2, rowGap: 0 };
  return (
    <Box flexDirection="row" flexWrap="wrap" {...spacing}>
      {keys.map((hint) => <ShortcutHint key={`${hint.key}${hint.label}`} hotkey={hint.key} label={hint.label} words={keyHintWords(hint)} />)}
    </Box>
  );
}

/**
 * How fresh a function's data is on Free and on Pro, with the account's own
 * plan marked. Plus reads some functions as Pro does and others as Free does,
 * which the two columns cannot say, so neither is marked for it.
 */
function FreshnessRows({ data, plan }: { data: FunctionFreshness; plan: CloudTier }) {
  const colors = useThemeColors();
  if (data.free === data.pro) {
    return <Text fg={colors.text} wrapText>{`${t(data.free)} · ${t("every plan")}`}</Text>;
  }
  const plans = [
    { plan: "Free", value: data.free, current: plan === "free" },
    { plan: "Pro", value: data.pro, current: plan === "pro" },
  ];
  return (
    <>
      {plans.map(({ plan, value, current }) => (
        <Box key={plan} flexDirection="row">
          <Box width={5} flexShrink={0}>
            <Text fg={current ? colors.textBright : colors.textDim} attributes={current ? TextAttributes.BOLD : 0}>{t(plan)}</Text>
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

function FunctionHelpCard({ fn, dismiss, dialogId, width, compact = false, inAppDocs = true }: AlertContext & {
  fn: HelpFunction;
  width: number;
  inAppDocs?: boolean;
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

  const help = fn.help;
  return (
    <DialogFrame title={`${fn.code} · ${t(fn.name)}`} onClose={dismiss}>
      <Box flexDirection="column" width={width} gap={compact ? 0 : 1}>
        <Text fg={colors.text} wrapText width={width}>{t(help?.summary ?? fn.description)}</Text>
        <Box flexDirection="column">
          <CardRow label="Usage">
            {usageLines(fn).map((line) => <Text key={line} fg={colors.textBright}>{line}</Text>)}
            {fn.aliases.length > 0 && <Text fg={colors.textDim}>{`${t("also")} ${fn.aliases.join(", ")}`}</Text>}
          </CardRow>
          {help && help.keys.length > 0 && (
            <CardRow label="Keys">
              <KeysRow keys={help.keys} />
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
      const width = Math.max(30, Math.min(CARD_WIDTH, viewportRef.current.width - TERMINAL_DIALOG_CHROME - 4));
      const compact = viewportRef.current.height < COMPACT_BELOW_ROWS;
      void dialog.alert({
        closeOnClickOutside: true,
        // The terminal host defaults to 60 columns; the desktop sizes to the content.
        style: { width: width + TERMINAL_DIALOG_CHROME, ...(compact ? { paddingY: 0 } : {}) },
        content: (context: AlertContext) => (
          <FunctionHelpCard {...context} fn={request.fn} width={width} compact={compact} inAppDocs={request.inAppDocs !== false} />
        ),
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
