import { useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { t, tc, tf } from "../../i18n";
import { useThemeColors } from "../../theme/theme-context";
import { Box, Text, useUiCapabilities } from "../../ui";
import { elapsedUnits } from "../../utils/datetime-format";
import { readableError } from "../../utils/reason-codes";
import { isProRefusalText } from "../../api-client/errors";
import { Spinner } from "./loading";
import { RefusedRead } from "./refused-read";
import { ButtonActionScope } from "./action-scope";
import { blendForContrast, higherContrast } from "../../theme/color-utils";
import { Button } from "./button";
import { formatDaysInText } from "../../utils/day-format";
import { usePaneFooter } from "../layout/pane/footer/registration";
import { useAppLanguage } from "../../i18n/react";
import { translatedUiError } from "../../utils/ui-error-text";

/** Asking again from an empty or failed state. */
export interface StatusRetry {
  /** Asks again. A returned promise keeps the button busy until it settles. */
  onRetry: () => unknown;
  /** "Retry", unless the check has a better verb, such as "Look again". */
  label?: string;
  /** The label while it runs: "Retrying..." for the default label. */
  pendingLabel?: string;
  /** The same check running from anywhere (the button, `r`, a timer), such as a resource's `loading`. */
  pending?: boolean;
  /** Said after "Checked just now." when an empty state comes back the same, such as "Still no careers system." */
  unchanged?: string;
}

export interface EmptyStateProps {
  title: string;
  message?: string;
  messageIsDisplayText?: boolean;
  hint?: string;
  actions?: ReactNode;
  /** A faint sketch of the filled pane (TableExample), under everything else. */
  example?: ReactNode;
  retry?: StatusRetry;
  status?: "empty" | "error";
}

type ShownStatus = "empty" | "error" | null;

interface RetryFeedback {
  pending: boolean;
  press: () => void;
  /** When a check ended on the state it started from; null once anything else is shown. */
  checkedAt: number | null;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return !!value && typeof (value as PromiseLike<unknown>).then === "function";
}

/**
 * A check is the button's own promise, `retry.pending`, or the body showing its spinner (`shown ===
 * "loading"`) once a retry has been offered.
 */
function useRetryFeedback(retry: StatusRetry | undefined, shown: ShownStatus | "loading"): RetryFeedback {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const inFlight = useRef(0);
  const mounted = useRef(true);
  const track = useRef<{ offered: boolean; checking: boolean; from: ShownStatus; last: ShownStatus }>({
    offered: false, checking: false, from: null, last: null,
  });
  if (retry) track.current.offered = true;
  const pending = inFlight.current > 0 || retry?.pending === true;
  const checking = pending || shown === "loading";
  const begin = () => {
    const state = track.current;
    if (state.checking) return;
    state.checking = true;
    state.from = state.last;
  };

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // After every commit: a check that just ended either confirms the state on
  // screen or clears the line, and anything else shown clears it. A body that
  // never offered a retry skips all of it.
  useEffect(() => {
    const state = track.current;
    if (!state.offered) return;
    if (checking) {
      begin();
      return;
    }
    // `shown` is not "loading" here: that counts as checking.
    if (state.checking) {
      state.checking = false;
      setCheckedAt(shown !== null && shown === state.from ? Date.now() : null);
    } else if (shown !== state.last) {
      setCheckedAt(null);
    }
    state.last = shown;
  });

  // "just now" turns into "2m ago" while the line stays up.
  const shownCheckedAt = checking ? null : checkedAt;
  useEffect(() => {
    if (shownCheckedAt === null) return;
    const timer = setInterval(rerender, 30_000);
    return () => clearInterval(timer);
  }, [shownCheckedAt]);

  const press = () => {
    if (!retry || pending) return;
    const result = retry.onRetry();
    if (!isThenable(result)) return;
    begin();
    inFlight.current += 1;
    rerender();
    const done = () => {
      inFlight.current -= 1;
      if (mounted.current) rerender();
    };
    result.then(done, done);
  };

  return { pending, press, checkedAt: shownCheckedAt };
}

function retryNote(retry: StatusRetry, status: "empty" | "error", checkedAt: number): string {
  const elapsed = elapsedUnits(Date.now() - checkedAt);
  const age = elapsed ? tf("{count}{unit} ago", { count: elapsed.count, unit: tc("age-unit", elapsed.unit) }) : t("just now");
  if (status === "error") return tf("Tried again {age}.", { age });
  const checked = tf("Checked {age}.", { age });
  return retry.unchanged ? `${checked} ${t(retry.unchanged)}` : checked;
}

/**
 * Desktop and web: whether a state sits flush against its pane's left edge,
 * read from the laid-out page. A pane often returns a bare EmptyState as its
 * whole body ("Select a ticker."); the state then takes the pane's inset
 * itself. One a container already placed (a table's empty slot, a sign-in
 * wall, a padded box) is left where it is, so the inset is never doubled.
 */
function useFlushInPane(enabled: boolean) {
  // A Box ref is cell geometry, not the element: the state finds itself by its DOM id.
  const id = `gloom-state-${useId()}`;
  const [flush, setFlush] = useState(false);
  // Read on every render (two rects; a state seldom renders) and whenever the state or its
  // pane changes size: a tab mounted hidden, a container whose padding moved the state's edge.
  // The inset is padding, so it never moves the edge this reads and the answer settles.
  useLayoutEffect(() => {
    if (enabled) measureFlush(id, setFlush);
  });
  useLayoutEffect(() => {
    if (!enabled || typeof ResizeObserver !== "function" || typeof document === "undefined") return;
    const element = document.getElementById(id);
    const pane = element?.closest(PANE_WINDOW_SELECTOR);
    if (!element || !pane) return;
    const observer = new ResizeObserver(() => measureFlush(id, setFlush));
    observer.observe(element);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [enabled, id]);
  return { id: enabled ? id : undefined, flush };
}

const PANE_WINDOW_SELECTOR = "[data-gloom-role=pane-window], [data-gloom-role=detached-pane-window]";

function measureFlush(id: string, setFlush: (flush: boolean) => void) {
  if (typeof document === "undefined") return;
  const element = document.getElementById(id);
  const pane = element?.closest(PANE_WINDOW_SELECTOR);
  if (!element || !pane) return;
  const box = element.getBoundingClientRect();
  // Not laid out yet (a tab mounted hidden): the resize that shows it reads it again.
  if (box.width === 0 && box.height === 0) return;
  setFlush(box.left - pane.getBoundingClientRect().left < STATE_FLUSH_PX);
}

/**
 * Closer to the pane's edge than this, a state has not been placed by anything.
 * Below the smallest padding a container gives it (`--gloom-space-xs`, 4px), so
 * a state 4px in, or 3.99 after rounding, is never inset a second time.
 */
const STATE_FLUSH_PX = 2;

export function EmptyState(props: EmptyStateProps) {
  const feedback = useRetryFeedback(props.retry, props.retry ? props.status ?? "empty" : null);
  const { nativePaneChrome } = useUiCapabilities();
  const { id, flush } = useFlushInPane(nativePaneChrome === true);
  const body = <EmptyStateBody {...props} feedback={feedback} domId={id} inset={flush} />;
  const refusal = [props.title, props.message].find(isProRefusalText);
  return refusal ? <RefusedRead text={refusal}>{body}</RefusedRead> : body;
}

function EmptyStateBody({ title, message, messageIsDisplayText, hint, actions, example, retry, status = "empty", feedback, domId, inset = false }: EmptyStateProps & {
  feedback: RetryFeedback;
  domId?: string;
  /** Desktop: take the pane's state inset (see useFlushInPane). */
  inset?: boolean;
}) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  usePaneFooter(
    `status-body:${useId()}`,
    () => ({ said: [title, ...(message ? [message] : [])] }),
    [message, title],
  );
  useAppLanguage();
  const retryButton = retry ? (
    <Button
      label={retry.label ?? "Retry"}
      pendingLabel={retry.pendingLabel ?? (retry.label ? undefined : "Retrying...")}
      pending={feedback.pending}
      onPress={feedback.press}
    />
  ) : null;
  // Provider messages must wrap at narrow pane widths rather than lose their tail,
  // and a bare reason code (UPSTREAM_ERROR) a pane passed on reads as words.
  return (
    <Box
      id={domId}
      flexDirection="column"
      data-gloom-status={status}
      data-gloom-ui="empty-state"
      style={inset ? NATIVE_STATE_INSET : undefined}
    >
      <Box><Text fg={status === "error" ? colors.negative : colors.textDim} wrapText>{translatedUiError(readableError(title))}</Text></Box>
      {message && <Box><Text fg={colors.textMuted} wrapText>{messageIsDisplayText ? message : translatedUiError(readableError(message))}</Text></Box>}
      {hint && <Box><Text fg={colors.textMuted} wrapText>{translatedUiError(readableError(hint))}</Text></Box>}
      {/* Wraps in a narrow pane rather than clipping the second action; a terminal wraps without a blank row. */}
      {(retryButton || actions) && (
        <Box flexDirection="row" flexWrap="wrap" gap={1} rowGap={nativePaneChrome ? undefined : 0} marginTop={1}>
          <ButtonActionScope>{retryButton}{actions}</ButtonActionScope>
        </Box>
      )}
      {retry && feedback.checkedAt !== null && (
        <Box><Text fg={colors.textMuted} wrapText>{retryNote(retry, status, feedback.checkedAt)}</Text></Box>
      )}
      {example}
    </Box>
  );
}

export interface NoticeProps {
  children: ReactNode;
  tone?: "muted" | "positive" | "warning" | "negative";
  variant?: "inline" | "callout";
}

/** Inline feedback leaves existing content visible, including stale data after a refresh failure. */
export function Notice({ children, tone = "warning", variant = "inline" }: NoticeProps) {
  const colors = useThemeColors();
  const native = useUiCapabilities().nativePaneChrome;
  const { id, flush } = useFlushInPane(native === true && variant === "inline");
  const color = tone === "muted" ? colors.textDim : colors[tone];
  const status = tone === "negative" ? "error" : "notice";
  const body = typeof children === "string" ? formatDaysInText(readableError(children)) : children;
  // Inline feedback keeps its original single-text shape: a flex row here collapses inside content-sized parents.
  if (variant !== "callout") {
    return (
      <Box id={id} data-gloom-status={status} data-gloom-ui="notice" style={flush ? { paddingInline: "var(--gloom-inset)" } : undefined}>
        <Text fg={color} wrapText>{body}</Text>
      </Box>
    );
  }
  const foreground = blendForContrast(color, colors.panel, higherContrast("#000000", "#ffffff", colors.panel), 4.5);
  return (
    <Box flexDirection="row" gap={1} paddingX={1} paddingY={native ? 0.35 : 0} backgroundColor={colors.panel} border={["left"]} borderColor={color} data-gloom-status={status} data-gloom-ui="notice" role={native ? tone === "negative" ? "alert" : "status" : undefined} aria-atomic={native ? true : undefined}>
      <Text fg={foreground}>!</Text><Box flexGrow={1} minWidth={0}><Text fg={foreground} wrapText>{body}</Text></Box>
    </Box>
  );
}

/**
 * What concerns the selected row of a table that has no detail of its own,
 * said under the table (DataTableView `rootAfter`) while the row is
 * selected: the whole reason behind the few words its row shows
 * (docs/pane-conventions.md, Row messages). Nothing while no row has one.
 */
export function RowNote({ children, tone = "warning" }: Pick<NoticeProps, "tone"> & { children: ReactNode | null | undefined }) {
  if (children == null || children === "") return null;
  return <Box paddingX={1} flexShrink={0}><Notice tone={tone}>{children}</Notice></Box>;
}

/** The one loading phrasing: "Loading ..." with three dots, never the ellipsis glyph. */
export function loadingText(thing?: string): string {
  return thing ? tf("Loading {thing}...", { thing: tc("pane-subject", thing) }) : t("Loading...");
}

/** The one failure phrasing: "<Thing> unavailable." */
export function unavailableText(thing: string): string {
  const text = tf("{thing} unavailable.", { thing: tc("pane-subject", thing) });
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface PaneStatusBodyProps {
  /** The caller has prepared the message, including any provider text, for display. */
  errorIsDisplayText?: boolean;
  loading?: boolean;
  error?: string | null;
  /** True when there is nothing to show and nothing is in flight. */
  empty?: boolean;
  subject?: string;
  loadingLabel?: string;
  errorTitle?: string;
  emptyTitle?: string;
  emptyMessage?: string;
  /** One more line under the empty message, as `EmptyState`'s `hint`. */
  emptyHint?: string;
  actions?: ReactNode;
  /** A faint sketch of the filled pane under the empty state, as `EmptyState`'s `example`. */
  example?: ReactNode;
  /** Asking again from the error or empty state; see StatusRetry. */
  retry?: StatusRetry;
  align?: "start" | "center";
  width?: number;
  height?: number;
  children?: ReactNode;
}

/** Desktop: where every empty, error, loading and locked state starts, the pane's 8px in from each edge. */
export const NATIVE_STATE_INSET = { padding: "var(--gloom-space-sm) var(--gloom-inset)" } as const;

/** State precedence remains explicit at the caller: pass loading/error only when replacing the body. */
export function PaneStatusBody({
  errorIsDisplayText,
  loading = false,
  error,
  empty = false,
  subject,
  loadingLabel,
  errorTitle,
  emptyTitle,
  emptyMessage,
  emptyHint,
  actions,
  example,
  retry,
  align = "start",
  width,
  height,
  children,
}: PaneStatusBodyProps) {
  useAppLanguage();
  const { nativePaneChrome } = useUiCapabilities();
  const status = error ? "error" : loading ? "loading" : empty ? "empty" : null;
  // Here rather than in the state, so a retry that shows the spinner while it
  // runs still says it tried once the same failure is back.
  const feedback = useRetryFeedback(retry, status);
  if (!status) return <>{children}</>;
  // Keyed so content that starts with a bare Box never reuses this padded node.
  const body = (
    <Box
      key="pane-status"
      width={width}
      height={height}
      flexGrow={align === "center" ? 1 : undefined}
      paddingX={1}
      paddingY={1}
      alignItems={align === "center" ? "center" : undefined}
      justifyContent={align === "center" ? "center" : undefined}
      data-gloom-status={status}
      data-gloom-ui="pane-status"
      // The desktop's state inset: the pane's 8px on every side, not a terminal row above and below.
      style={nativePaneChrome ? NATIVE_STATE_INSET : undefined}
    >
      {status === "loading" ? <Spinner label={loadingLabel ?? loadingText(subject)} /> : (
        <EmptyStateBody
          status={status}
          title={status === "error" ? errorTitle ?? (subject ? unavailableText(subject) : error!) : emptyTitle ?? t("Nothing to show yet.")}
          messageIsDisplayText={status === "error" && errorIsDisplayText}
          message={status === "error"
            ? ((errorTitle || subject) && error && error !== (errorTitle ?? unavailableText(subject!)) ? error : undefined)
            : emptyMessage}
          hint={status === "empty" ? emptyHint : undefined}
          actions={actions}
          example={status === "empty" ? example : undefined}
          retry={retry}
          feedback={feedback}
        />
      )}
    </Box>
  );
  return status === "error" && isProRefusalText(error) ? <RefusedRead key="refused-read" text={error!} width={width} height={height}>{body}</RefusedRead> : body;
}
