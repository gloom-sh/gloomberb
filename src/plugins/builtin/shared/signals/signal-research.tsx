import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { apiClient } from "../../../../api-client";
import { cloudDisplayScope, useCloudDisplayScope, usePlanAccess } from "../../../../api-client/plan-access";
import { recordResearchActivity } from "../../../../api-client/research-activity";
import { Button, Icon, usePaneMenuItems } from "../../../../components";
import { t } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { useShortcut } from "../../../../react/input";
import { isPlainKey } from "../../../../utils/keyboard";
import { useAppSelector } from "../../../../state/app/context";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../ui";
import { NATIVE_CLIP_STYLE } from "../../../../components/ui/clip-style";
import { formatDay, formatDaysInText } from "../../../../utils/day-format";
import { publicTickerKey } from "../../../../utils/exchanges";
import { displayWidth, truncateToDisplayWidth } from "../../../../utils/format";
import { logFailure } from "../../../../utils/log-failure";
import { useCloudUpgradeAction } from "../../../cloud-ui";
import { getSharedRegistry } from "../../../registry";
import { usePluginAppActions } from "../../../runtime";
import { SignalHeading, SignalPreview } from "./signal-preview";
import { signalPreviewLine, signalSummary } from "./signal-summary";
import { signalText } from "./signal-display";
import { askSignalFeedOn, currentSignal, feedCardLine, loadSignalPage, signalPrompt, signalRequest, type AskFeedCard } from "./signal-feed";

type Surface = "ask" | "ticker" | "answer";
const STATUS_TEXT = {
  checking: "Checking source…",
  changed: "This signal has changed. Refresh to see the latest evidence.",
  unavailable: "This research is unavailable right now.",
  failed: "Couldn’t check the source. Try again.",
} as const;
type StatusKey = keyof typeof STATUS_TEXT;
const panes = new Map([
  ["jobs", "jobs-pane"], ["hiring", "hiring-pane"], ["guidance", "company-guidance-pane"],
  ["kpis", "company-kpis-pane"], ["monthly", "company-kpis-pane"], ["calls", "earnings-calls-pane"],
  ["insider", "insider-pane"], ["social", "social-mentions-pane"], ["estimates", "earnings-estimates-pane"],
  ["options", "options-pane"], ["funds", "crypto-etf-flows-pane"], ["positioning", "cot-cot"], ["perps", "perps-pane"],
  ["cds", "cds-pane"],
]);

function track(surface: Surface, kind: string, event: "signal_viewed" | "signal_evidence" | "signal_asked" | "signal_upgrade" | "signal_research") {
  const family = ["jobs", "calls", "kpis", "guidance", "insider", "series", "social", "cds"].includes(kind) ? kind : "other";
  recordResearchActivity(event, undefined, undefined, { placement: surface + "-" + family });
}

type Page = { key: string; cards: AskFeedCard[]; next?: string };
const empty: AskFeedCard[] = [];

/** No global response cache. Key by the current account and entitlement even
 * between a session change and the effect that clears the old response. */
export function useSignalPage(request: string | null, view: "ask" | "ticker" | "history" = "ticker", id?: string) {
  const scope = useCloudDisplayScope();
  const enabled = useAppSelector((state) => askSignalFeedOn(state.config));
  const body = enabled && scope ? request : null;
  const key = JSON.stringify([scope, body, view, id]);
  const [page, setPage] = useState<Page>();
  const [cursor, setCursor] = useState<{ key: string; before: string }>();
  const before = cursor?.key === key ? cursor.before : undefined;
  useEffect(() => {
    if (!body) {
      setPage(undefined);
      return;
    }
    const controller = new AbortController();
    const read = () => {
      loadSignalPage(body, controller.signal, view, before, id).then(({ cards, next }) => {
        if (controller.signal.aborted || scope !== cloudDisplayScope()) return;
        const items = cards.filter((card) => card.research && (!id || id === card.id));
        setPage((old) => {
          const prior = before && old?.key === key ? old.cards.filter((card) => !items.some((item) => item.id === card.id)) : [];
          return { key, cards: [...prior, ...items], next };
        });
      }, () => {
        if (!controller.signal.aborted && !before) setPage({ key, cards: [] });
      });
    };
    const start = setTimeout(read, 140);
    const refresh = view !== "history" ? setInterval(read, 15 * 60_000) : undefined;
    return () => { controller.abort(); clearTimeout(start); clearInterval(refresh); };
  }, [body, key, view, before, id, scope]);
  const current = page?.key === key ? page : undefined;
  const next = current?.next;
  return { cards: current?.cards ?? empty, pending: !!body && !current, more: next && next !== before ? () => setCursor({ key, before: next }) : undefined };
}

type Proof = NonNullable<AskFeedCard["research"]>["evidence"];
export function SignalProof({ rows, width }: { rows: Proof; width: number }) {
  const colors = useThemeColors();
  const native = useUiCapabilities().nativePaneChrome;
  return <Box flexDirection="column" flexShrink={0} style={native ? { gap: "var(--gloom-space-xs)" } : undefined}>
    {rows.map(({ label, value }, i) => {
      const narrow = displayWidth(label + value) + 5 > width;
      return <Box key={i} flexDirection={narrow ? "column" : "row"} justifyContent="space-between" flexShrink={0}>
        <Text wrapText fg={colors.textDim}>{formatDaysInText(label)}</Text>
        <Text wrapText fg={colors.textBright} attributes={narrow ? undefined : TextAttributes.BOLD}>{value}</Text>
      </Box>;
    })}
  </Box>;
}

const reading = { fontFamily: "var(--gloom-font-reading)", fontSize: "var(--gloom-type-body)", lineHeight: 1.4, width: "100%", textAlign: "left" } as const;
const actionStyle = { fontFamily: "var(--gloom-font-reading)", gap: "var(--gloom-space-xs)" } as const;

const askTemplate = "askg-pane";
// The paid projection replaces the preview after a session change, remounting
// cards. Keep only the explicit destination across that transition, in memory.
interface Destination { id: string; owner: string; surface: Surface; until: number }
let pending: Destination | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function rememberDestination(destination?: Destination) {
  pending = destination;
  listeners.forEach((notify) => notify());
}
const pendingSnapshot = () => pending;
// Only the last explicitly submitted question, to reconnect its answer across
// panes. No portfolio, evidence, query text or persistent storage.
let submitted: { digest: number; body: string; id: string; owner?: string; until: number } | undefined;
function digest(text: string) {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(31, hash) + text.charCodeAt(i)) | 0;
  return hash;
}

interface Props {
  card: AskFeedCard;
  surface: Surface;
  width: number;
  onAsk?: (question: string) => void;
  exhausted?: boolean;
  onDismiss?: () => void;
  openAll?: () => void;
  detail?: boolean;
  /** Overview: one direct observation beside the quote, retaining the normal evidence, Ask and research actions. */
  featured?: boolean;
  keyboardActive?: boolean;
}

function ResearchKeys({ inspect, ask, open }: { inspect: () => void; ask?: () => void; open?: () => void }) {
  useShortcut((event) => {
    const action = isPlainKey(event, "e") ? inspect : isPlainKey(event, "a") ? ask : isPlainKey(event, "o") ? open : undefined;
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    action();
  });
  return null;
}

/** A fact is inspectable without spending a turn or opening the plan dialog.
 * Only explicitly chosen, installed research panes may receive parameters. */
export function SignalPanel({ card, surface, width, onAsk, exhausted, onDismiss, openAll, detail, featured, keyboardActive }: Props) {
  const language = useAppLanguage();
  const colors = useThemeColors();
  const native = useUiCapabilities().nativePaneChrome;
  const { createPaneFromTemplate } = usePluginAppActions();
  const disabled = useAppSelector((state) => state.config.disabledPlugins);
  const registry = getSharedRegistry();
  const available = (id: string) => !!registry?.paneTemplates.has(id) && !registry.getDisabledPaneTemplateOwner(id, disabled);
  const access = usePlanAccess();
  const scope = useCloudDisplayScope();
  const research = card.research!;
  const action = research.action;
  const kind = action?.kind ?? "";
  const pane = panes.get(kind);
  const locked = action?.plan === "pro" ? !access.hasProAccess : action?.plan === "plus" && !access.hasLiveAccess;
  const upgrade = useCloudUpgradeAction(surface + "-signals", action?.plan === "plus" ? "plus" : "pro");
  const [expanded, setExpanded] = useState(!!detail);
  const [history, setHistory] = useState(false);
  const [statusKey, setStatusKey] = useState<StatusKey | null>(null);
  const status = statusKey ? signalText(STATUS_TEXT[statusKey], language) : "";
  const owner = apiClient.getCurrentUser()?.id;
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), [card.id, scope]);
  useEffect(() => { track(surface, kind, "signal_viewed"); }, [kind, surface]);
  const here = surface === "ticker" ? "ticker" : "ask";
  const canOpen = !!action && (kind === "series" ? locked || !!research.history?.length : pane && available(pane));
  const canAsk = surface !== "answer" && (onAsk || available(askTemplate)) && !exhausted;
  const inspect = () => {
    if (!expanded) track(surface, kind, "signal_evidence");
    else setHistory(false);
    setExpanded(!expanded);
  };
  const act = useCallback((intent: "ask" | "research") => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setStatusKey("checking");
    currentSignal(card, controller.signal, here).then((fresh) => {
      if (controller.signal.aborted || scope !== cloudDisplayScope()) return;
      if (!fresh) { setStatusKey("changed"); return; }
      setStatusKey(null);
      if (intent === "ask") {
        const prompt = signalPrompt(fresh);
        submitted = { digest: digest(prompt), body: signalRequest(card.symbol, card.exchange), id: card.id, owner: apiClient.getCurrentUser()?.id, until: Date.now() + 30 * 60_000 };
        track(surface, kind, "signal_asked");
        if (onAsk) onAsk(prompt);
        else createPaneFromTemplate(askTemplate, { arg: prompt });
        return;
      }
      const target = fresh.research?.action;
      if (!target || target.kind !== kind || (target.plan !== "free" && !target.params && kind === "series")) {
        setStatusKey("unavailable");
        return;
      }
      if (kind === "series") {
        setHistory(true);
        setExpanded(true);
      } else if (pane) {
        const about = fresh.about ?? fresh;
        const symbol = target.params?.symbol ?? publicTickerKey(about.symbol, about.exchange);
        const values = { ...target.params, signalId: fresh.id, ...(kind === "monthly" ? { tab: "monthly" } : {}) };
        createPaneFromTemplate(pane, { symbol, arg: kind === "positioning" ? about.symbol.replace(/=F$/, "") : symbol, values });
      }
      track(surface, kind, "signal_research");
    }).catch(() => { if (!controller.signal.aborted) setStatusKey("failed"); });
  }, [card, createPaneFromTemplate, here, kind, onAsk, pane, scope, surface]);
  const intent = useSyncExternalStore(subscribe, pendingSnapshot, pendingSnapshot);
  useEffect(() => {
    if (!pending || intent !== pending) return;
    if (pending.until <= Date.now() || pending.owner !== owner) { rememberDestination(); return; }
    if (pending.id !== card.id || pending.surface !== surface || locked || !canOpen) return;
    rememberDestination();
    act("research");
  }, [intent, owner, card.id, surface, canOpen, locked, act]);
  const open = () => {
    if (locked) {
      track(surface, kind, "signal_upgrade");
      rememberDestination();
      const remember = () => {
        const account = apiClient.getCurrentUser()?.id;
        if (account && (!owner || owner === account)) {
          rememberDestination({ id: card.id, surface, owner: account, until: Date.now() + 10 * 60_000 });
        }
      };
      upgrade({ onOpening: remember, onEntitled: remember }).catch(logFailure("signals", "Opening plan details failed"));
    } else if (history) setHistory(false);
    else act("research");
  };
  const ask = () => act("ask");
  const tier = locked ? (action?.plan === "plus" ? " · Plus" : " · Pro") : "";
  const destination = history ? signalText("Hide history", language) : featured && kind === "calls" ? "Transcript" : action?.label ?? "";
  const label = destination + tier;
  const proofLabel = signalText(expanded ? "Hide evidence" : "See evidence", language);
  usePaneMenuItems("signal:" + surface + ":" + card.id, () => [
    { id: "proof", label: proofLabel + " · " + card.symbol, onSelect: inspect },
    ...(canOpen ? [{ id: "open", label, onSelect: open }] : []),
    ...(canAsk ? [{ id: "ask", label: card.question, onSelect: ask }] : []),
  ], [card, canAsk, canOpen, label, proofLabel, open, ask, language]);
  const fact = feedCardLine(card);
  const limit = Math.max(12, width - 4);
  const showAction = canOpen && (surface !== "ask" || expanded);
  // A featured quotation credits its speaker and quarter once, in the disclosure.
  // Inspecting a source stays free even when the underlying research pane is paid.
  const summary = featured && kind === "calls" ? signalSummary(card, language) : undefined;
  const call = summary && "quote" in summary ? summary : undefined;
  const callTitle = call?.topic.replace(/^(Q[1-4] FY\d{4}) · /, "$1 call · ");
  const signalsLabel = t(featured && width < 50 ? "Signals" : "All signals");
  const headingWidth = !native && featured ? Math.max(1, width - (openAll ? displayWidth(signalsLabel) + 3 : 0) - 2) : undefined;
  const heading = native ? <SignalHeading card={card} call={callTitle} year={!openAll} />
    : <Text fg={colors.textDim} width={headingWidth} wrapText={featured} wrapMode="word">{callTitle ?? research.family + " · " + formatDay(card.day, openAll ? "no-year" : "full")}</Text>;
  const source = call && call.topic.startsWith(research.source.replace(/ earnings call$/, "") + " · ")
    ? research.family : research.source;
  return (
    <Box flexDirection="column" flexShrink={0} minWidth={0} data-gloom-role="signal-research"
      style={native ? { gap: featured || surface === "ask" ? "var(--gloom-space-xs)" : "var(--gloom-space-sm)", minWidth: 0, flexGrow: surface === "ask" ? 1 : 0 } : undefined}>
      {keyboardActive && <ResearchKeys inspect={inspect} ask={canAsk ? ask : undefined} open={showAction ? open : undefined} />}
      {surface !== "ask" && <Box flexDirection="row" gap={native && featured ? 2 : 0} justifyContent="space-between" alignItems="center">
        {featured ? <Box flexShrink={1} minWidth={0} alignItems="flex-start">
          <Button compact flush height="auto" variant="plain" stopPropagation label={proofLabel + " · " + (callTitle ?? research.family)}
            title={proofLabel + " · " + formatDay(card.day)} expanded={expanded} onPress={inspect}>
            <Box flexDirection="row" gap={1} alignItems="center" minWidth={0}>
              {heading}
              <Icon name={expanded ? "sort-up" : "chevron-down"} color={colors.textDim} />
            </Box>
          </Button>
        </Box> : heading}
        {openAll && <Button compact flush variant="plain" stopPropagation label="All signals" onPress={openAll}>
          <Box flexDirection="row" alignItems="center" style={native ? actionStyle : undefined}>
            <Text fg={colors.text}>{signalsLabel}</Text><Icon name="chevron-right" />
          </Box>
        </Button>}
        {onDismiss && <Button compact flush variant="quiet" label="Dismiss" onPress={onDismiss} />}
      </Box>}
      {native && !expanded ? <Button compact flush height="auto" variant="plain" stopPropagation
        label={proofLabel + " · " + fact} title={fact} expanded={expanded} onPress={inspect}>
        <SignalPreview card={card} width={width} compact={surface === "ask" || featured} featured={featured} />
      </Button> : <Text wrapText fg={colors.textBright} style={native ? reading : undefined}>{call?.quote ?? (expanded || kind === "calls" ? fact : signalPreviewLine(card))}</Text>}
      {expanded && <>
        <SignalProof width={width} rows={research.evidence.filter((row) => !card.line.includes(row.value) || row.value.length < 48)} />
        {research.note && <Text wrapText fg={colors.textDim}>{formatDaysInText(research.note)}</Text>}
        {history && !locked && research.history && <SignalProof width={width} rows={research.history} />}
      </>}
      {(expanded || surface === "answer") && <Text wrapText fg={colors.textMuted}>{source} · {formatDay(research.observed)}</Text>}
      <Box flexDirection={!native && showAction && displayWidth(label) + 26 > width ? "column" : "row"}
        gap={1} alignItems={native ? "center" : "flex-start"} flexWrap={native ? "wrap" : undefined}
        justifyContent={surface === "ask" && !expanded ? "space-between" : "flex-start"}
        style={native ? { marginTop: surface === "ask" ? "auto" : undefined, columnGap: "var(--gloom-space-lg)", rowGap: "var(--gloom-space-sm)" } : undefined}>
        {!featured && <Button compact flush variant="plain" stopPropagation label={proofLabel} expanded={expanded} onPress={inspect}>
          <Box flexDirection="row" alignItems="center" style={native ? actionStyle : undefined}>
            <Icon name={expanded ? "chevron-down" : "chevron-right"} color={colors.textDim} />
            <Text fg={colors.text}>{signalText(expanded ? "Hide evidence" : "Evidence", language)}</Text>
          </Box>
        </Button>}
        {canAsk && <Button compact flush={!featured} variant={featured ? "secondary" : "plain"} stopPropagation label={"Ask Gloom · " + card.question} title={card.question} onPress={ask}>
          <Box flexDirection="row" alignItems="center" style={native ? actionStyle : undefined}>
            <Icon name="ask" color={featured ? colors.borderFocused : colors.textBright} size={14} />
            <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>Ask Gloom</Text>
          </Box>
        </Button>}
        {showAction && <Button compact flush={featured} variant={featured ? "plain" : "secondary"} stopPropagation onPress={open} desktopShortcut={keyboardActive ? "O" : undefined} label={label}
          displayLabel={truncateToDisplayWidth(destination, limit - displayWidth(tier)) + tier} title={label}>
          {featured ? <Box flexDirection="row" alignItems="center" gap={1} minWidth={0}>
            <Text fg={colors.borderFocused} style={native ? NATIVE_CLIP_STYLE : undefined}>{truncateToDisplayWidth(destination, limit)}</Text>
            <Icon name={locked ? "lock" : kind === "series" ? (history ? "sort-up" : "chevron-down") : "open"} color={locked ? colors.textDim : colors.borderFocused} />
          </Box> : native ? <Box flexDirection="row" alignItems="center" style={{ ...actionStyle, minWidth: 0 }}>
            <Text fg={colors.text} style={NATIVE_CLIP_STYLE}>{destination}</Text>
            {tier && <Text fg="var(--gloom-locked)" style={{ flexShrink: 0 }} attributes={TextAttributes.BOLD}>{tier}</Text>}
          </Box> : null}
        </Button>}
      </Box>
      {!!status && <Text fg={colors.textDim} wrapText>{status}</Text>}
    </Box>
  );
}

export function submittedSignal(prompt: string, scope: string | null) {
  return scope && submitted && submitted.owner === apiClient.getCurrentUser()?.id && submitted.until > Date.now() && digest(prompt) === submitted.digest ? submitted : undefined;
}
