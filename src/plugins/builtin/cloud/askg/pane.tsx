import { t, tf } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { requestAuthDialog } from "../../../../account/auth-dialog";
import { recordWallCtaClicked } from "../../../../api-client/research-activity";
import { useCloudPromptsActive } from "../../../cloud-prompts";
import { useWallView } from "../auth-actions";
import { GuestExamples } from "./guest-examples";
import { CLOUD_PLAN_KEY, SignInWall, useCloudUpgradeAction } from "../../../cloud-ui";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { apiClient } from "../../../../api-client";
import { portfolioQuote } from "../../../../portfolio/valuation-quote";
import type { ASKGConversationSummary } from "../../../../api-client/askg";
import { getVerifiedCloudSession, getVerifiedCloudSessionVersion, subscribeVerifiedCloudSession, type VerifiedCloudSession } from "../../../../api-client/verified-session";
import {
  Box,
  ScrollBox,
  Text,
  TextAttributes,
  useCommandBarShortcut,
  useRendererHost,
  useUiCapabilities,
  type BoxRenderable,
  type ScrollBoxRenderable,
  type TextareaRenderable,
} from "../../../../ui";
import {
  Button,
  Divider,
  EmptyState,
  getPaneSidebarWidth,
  IconButton,
  MessageComposer,
  PaneStatusBody,
  Prose,
  shouldShowPaneSidebar,
  usePaneFooter,
  type PaneHint,
} from "../../../../components";
import { choiceDialog, textPromptDialog } from "../../../../components/ui";
import { MarkdownText } from "../../../../components/markdown-text";
import { READER_MEASURE_CHARACTERS, ReaderMeasure } from "../../../../components/reader/reader-text";
import { matchesKeyChord } from "../../../../app/keybindings";
import { useShortcut } from "../../../../react/input";
import {
  useAppDispatch,
  useAppGetState,
  useAppSelector,
  usePaneAppConfig,
} from "../../../../state/app/context";
import { usePaneSession, usePaneSessionState } from "../../../../state/pane-session";
import { scrollBoxByPageKey } from "../../../../state/pane-scroll-registry";
import { usePaneScrollPosition } from "../../../../components/use-scrollbox-layout";
import { usePaneUnsentWork } from "../../../../state/pane-unsent-work";
import { fxRateCurrencies } from "../../../../utils/currency-units";
import { useInlineTickerOpener, useInlineTickers } from "../../../../state/hooks/inline-tickers";
import { useRemoteControlHandler } from "../../../../remote/app-host";
import { RemoteUiScope } from "../../../../remote/semantic-tree";
import { ASKG_PROMPT_SCOPE } from "../terminal-relay/policy";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PaneProps, PanePersonalData } from "../../../../types/plugin";
import type { ContextMenuItem } from "../../../../types/context-menu";
import { collectUniqueTickerSymbols } from "../../../../tickers/tokenizer";
import { countEscapeTowardClose } from "../../../../utils/double-escape-close";
import { isPlainKey } from "../../../../utils/keyboard";
import { truncateWithEllipsis, wrapTextLines } from "../../../../utils/text-wrap";
import { usePluginAppActions, usePluginConfigState, usePluginTickerActions } from "../../../runtime";
import { usePluginRenderContext } from "../../../runtime/context";
import { getSharedMarketDataCoordinator } from "../../../../market-data/coordinator";
import { resolveEntryData } from "../../../../market-data/selectors";
import { useCloudDisplayScope, usePlanAccess } from "../../../../api-client/plan-access";
import { afterLayout, revealInScrollBox } from "../../../../components/ui/reveal-in-scroll-box";
import { describePortfolioTab } from "../../portfolio/analytics/portfolio-selection";
import {
  buildASKGSourceShare,
  type ASKGSourceShare,
  resolveToolPaneTarget,
} from "./host";
import { askgDrawsPanes, createASKGPaneSession, disposeASKGPaneSession } from "./pane-session";
import { getSharedRegistry } from "../../../registry";
import {
  answerReadNothing,
  answerSourcesByTurn,
  answerText,
  answerWithSourceLinks,
  createSourceResolver,
  formatSourceCommand,
  CITED_LINK_SCHEME,
  linkCitations,
  SOURCE_LINK_SCHEME,
  sourceRefFromHref,
  type ASKGAnswerSource,
  type ASKGSourceTarget,
} from "./sources";
import { AnswerSources, answerSourceLabel } from "./answer-sources";
import { AnswerArtifacts, PlacedBlock, useBlockColumn } from "./answer-artifacts";
import { ANSWER_BLOCK_INSET_CELLS, ANSWER_LEAD_STYLE, ANSWER_TABLE_STYLE, answerLead } from "./answer-block";
import { answerSegments } from "./placed-blocks";
import { findPaneInstance, type AppConfig } from "../../../../types/config";
import { AnswerPane } from "./answer-pane";
import { createAnswerPaneReader, type ASKGAnswerPane } from "./answer-panes";
import { AnswerSignal } from "./answer-signal";
import {
  AnswerFollowUps,
  FollowUpCompletionHint,
  followUpCompletionForDraft,
  followUpKey,
} from "./answer-follow-ups";
import { openSharedPane } from "../../../../shares/open";
import { createShare, openLiveShareUrl } from "../../../../shares/api";
import { ApiRequestError } from "../../../../api-client/errors";
import { personalDataNotice } from "../../../../shares/pane-image";
import { readyToShare } from "../../../../shares/ready";
import {
  askgConversationLabel,
  askgConversationListStore,
  sameTranscript,
} from "./conversation-store";
import {
  askgLiveRuns,
  filterConversations,
  mergeConversationsWithLiveRuns,
  type ASKGConversationListItem,
} from "./live-runs";
import { confirmDialog } from "../../../../components/ui/confirm-dialog";
import { useDialog, type AlertContext } from "../../../../ui/dialog";
import { askgAttachmentHandoff, askgQuestionHandoff, subscribeASKGDataExplained, subscribeASKGProfileEdits } from "./pending-question";
import type { AskGloomPaneAttachment } from "../../../../ask-gloom/pane-request";
import { moveComposerCursorToOffset } from "../chat/content/composer-cursor";
import {
  ASKG_PANE_QUESTION,
  attachPane,
  keepsPaneAttachmentLocal,
  type ASKGAttachedPane,
} from "./pane-attachment";
import { askAccountTickers, askHiddenBrokerScope, askOwnsWorkspace } from "./broker-scope";
import {
  ATTACH_PANE_KEY,
  AttachedPaneBlock,
  attachedPaneBlockHeight,
  LEAVE_OUT_PANE_KEY,
} from "./attached-pane";
import { ASKGConversationSidebar } from "./sidebar";
import { ASKG_FULL_VIEW_PANE_ID, askFullViewOffered, openAskFullView, setAskFullViewAttention } from "./full-view";
import { ASK_PROFILE_CLOUD_PLUGIN_ID, ASK_PROFILE_SETTING, askProfile, hasUnownedAskProfile, saveAskProfile } from "./profile";
import { askgStarterCards, askgStarters, type AskStarter } from "./starters";
import { askgFirstLookNames, askgNames, askgSignals, firstLookRequests, type ASKGSignal } from "./signals";
import { ASK_ASKED_NAMES_SETTING, askedInTitles, rememberAsked, storedAsked, turnSubjects, type AskedName } from "./asked";
import { ASK_MARKET_INDEX, ASK_MARKET_NAMES } from "./market-names";
import { useAccountWorkspaceOwner } from "../../../../sync/react";
import { ASK_SIGNAL_FEED_SETTING, loadAskSignalFeed, type AskFeedCard } from "../../shared/signals/signal-feed";
import { ASK_POSITIONS_CARD_SETTING, AskFirstLook, type AskPositionsOffer } from "./first-look";
import { AskDataExplainedDialog } from "./data-explained";
import { brokerAddOffered, startBrokerAdd } from "../../broker/broker-manager/add-request";
import { usePositionsImport } from "../../portfolio/portfolio-list/positions-import";
import type { TickerRecord } from "../../../../types/ticker";
import {
  ASK_COLUMN_CELLS,
  ASK_CONVERSATION_COLUMN_STYLE,
  ASK_HEADING_STYLE,
  ASK_LIST_GAP,
  ASK_NEW_CONVERSATION,
  ASK_PROSE_STYLE,
  ASK_RAIL_MIN_VIEW_CELLS,
  AskFullViewFrame,
  AskRail,
  AskSendControl,
  askFieldHeight,
  askRailWidth,
  askTitleRepeatsQuestion,
  useAskFullView,
} from "./full-view-layout";
import {
  activeTurn,
  canRateTurn,
  canRetryASKGError,
  describeASKGError,
  formatCellValue,
  isTurnRunning,
  pendingConfirmation,
  toolResultTables,
  type ASKGConversationState,
  type ASKGErrorState,
  type ASKGToolRow,
  type ASKGTurn,
  type ASKGTurnFeedback,
} from "./model";
import type { ASKGFeedbackRating, ASKGFeedbackReason, JsonValue } from "./protocol";
import { describeToolRow, toolTitle, type ToolDisplayContext } from "./tool-display";
import {
  canUndo,
  ToolResultDetail,
  toolGroupId,
  TurnTools,
  turnTimelineIds,
  UNDO_KEY,
} from "./tool-timeline";
import { ClippedText } from "../../../../components/ui/display";
import { TurnProgress, TurnQuestion } from "./turn-parts";
import { logFailure } from "../../../../utils/log-failure";
import { functionsForQuestion, type FunctionForQuestion } from "../../../../cli/pane-functions/catalog";
import { ASKG_QUESTION_FUNCTIONS } from "./lock-note";
import { asksForExport } from "../../../../cli/known-gaps";
import { errorMessage } from "../../../../utils/errors";

export const ASKG_PANE_ID = "askg";

const MIN_DETAIL_HEIGHT = 8;
/** The composer grows with the question up to this many lines, then scrolls. */
const MAX_COMPOSER_LINES = 6;
/** The daily allowance is news only once it runs low. */
const LOW_QUOTA = 20;

function remainingQuestions(count: number): string {
  if (count === 0) return t("No questions left today");
  return count === 1 ? t("1 question left today") : tf("{count} questions left today", { count });
}

/** What unlocks Ask Gloom: a free account with a verified email; a paid plan only changes the model. */
const ASKG_WALL_HINT = "Free with a verified Gloom account.";
/** The AI that runs on the reader's own provider key instead: AGENT, from the BYOK AI plugin, which typing AGENT installs. */
const ASKG_WALL_OWN_KEY = "Or use your own AI provider key: AGENT, from the BYOK AI plugin.";
/** Where a pane's rows go to a spreadsheet, for a question that asks for one. */
const ASKG_WALL_EXPORT = "To export, open the pane and pick Export CSV in its ... menu.";

/**
 * The wall's hint, the routes `fn ASKG`'s note gives (`askgLockNote`): the account, the AI on the
 * reader's own key, and what answers without AI.
 */
function askgWallHint(found: readonly FunctionForQuestion[], commandBarKey: string, question: string | null): string {
  const withoutAi = found.length > 0
    ? tf("You can also explore {functions}.", {
      functions: found.map((entry) => `${entry.input ?? entry.code} ${t(entry.label)}`).join(", "),
    })
    : tf("Without AI, type a topic in the command bar{shortcut} to find its function.", {
      shortcut: commandBarKey ? ` (${commandBarKey})` : "",
    });
  // A question that asks for a file ("export ... to a spreadsheet") is told where every pane writes one.
  const exporting = question && asksForExport(question) ? ` ${t(ASKG_WALL_EXPORT)}` : "";
  const queued = question ? `“${truncateWithEllipsis(question.replace(/\s+/g, " "), 160)}”\n` : "";
  return `${queued}${t(ASKG_WALL_HINT)} ${t(ASKG_WALL_OWN_KEY)} ${withoutAi}${exporting}`;
}

/** The functions the catalog finds for a question asked behind the sign-in wall (`functionsForQuestion`); none without one. */
function useWallQuestionFunctions(question: string | null): FunctionForQuestion[] {
  const [found, setFound] = useState<FunctionForQuestion[]>([]);
  useEffect(() => {
    const registry = getSharedRegistry();
    if (!question || !registry) {
      setFound([]);
      return;
    }
    let live = true;
    functionsForQuestion(registry, question, ASKG_QUESTION_FUNCTIONS).then((entries) => {
      if (live) setFound(entries);
    }, logFailure("askg.pane", "Find the functions for a question failed"));
    return () => {
      live = false;
    };
  }, [question]);
  return found;
}

function changeLabel(row: ASKGToolRow): string {
  if (row.writeTier === "read") return t("changes data");
  if (row.writeTier === "ui-write") return t("changes layout");
  if (row.writeTier === "user-data") return t("changes your data");
  return t("changes broker");
}

function previewLines(preview: JsonValue | undefined): string[] {
  if (preview == null) return [];
  if (typeof preview === "string") return preview.split("\n");
  if (typeof preview === "number" || typeof preview === "boolean") return [String(preview)];
  if (Array.isArray(preview)) return preview.map((entry) => formatCellValue(entry));
  return Object.entries(preview).map(([key, value]) => `${key}: ${formatCellValue(value)}`);
}

/** Upgrade from a Pro-only answer, on the key every Pro prompt uses. */
const UPGRADE_KEY = CLOUD_PLAN_KEY;

/** A daily cap on the standard tier, which Pro's higher limit lifts. */
function upgradeLiftsCap(error: ASKGErrorState): boolean {
  return error.code === "daily_turn_cap" && error.tier === "standard";
}

const NO_EXAMPLES: string[] = [];
const NO_SIGNALS: ASKGSignal[] = [];
const NO_FEED: readonly AskFeedCard[] = [];
/** How long an answer of the signal feed stands before the first look asks again: the stories behind it change a few times a day. */
const SIGNAL_FEED_EVERY_MS = 30 * 60_000;
const NO_NAMES: Array<{ symbol: string; name: string | null }> = [];
const NO_ASKED: AskedName[] = [];
const ASK_MARKET = { index: ASK_MARKET_INDEX, names: ASK_MARKET_NAMES };
/** Positions imported from the tab's first look need no pane shown: its names and signals follow the profile. */
function ignoreImported(): void {}

/** Wait before asking the server to search message text across stored conversations. */
const SIDEBAR_SEARCH_DEBOUNCE_MS = 180;
/** How long a conversation may take to load before the body says so; under this the one on screen stays. */
const OPENING_GRACE_MS = 120;
/** The conversations at the top of the list whose transcripts are read when the list arrives. */
const READ_AHEAD_ROWS = 5;

/**
 * Resolves once what was just set has been drawn, so a press is answered on
 * screen before the work it starts. A window that draws no frames is not waited on.
 */
function afterPaint(): Promise<void> {
  return new Promise((resolve) => {
    // The terminal draws on its own clock: the next turn of the loop is enough there.
    if (typeof globalThis.requestAnimationFrame !== "function") {
      setTimeout(resolve, 0);
      return;
    }
    const timer = setTimeout(resolve, 50);
    globalThis.requestAnimationFrame(() => {
      clearTimeout(timer);
      setTimeout(resolve, 0);
    });
  });
}

/** How soon the first look reads the prices again after it comes up (the app is still fetching them at launch), and how often after. */
const FIRST_LOOK_EARLY_MS = [2_000, 6_000, 15_000];
const FIRST_LOOK_EVERY_MS = 60_000;
/** How often the tab's first look reads the prices of the person's names again. */
const FIRST_LOOK_PRICES_EVERY_MS = 5 * 60_000;

/** A count that goes up when the first look should read what is on hand again; still while `active` is false. */
function useFirstLookClock(active: boolean): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const bump = () => setTick((value) => value + 1);
    const early = FIRST_LOOK_EARLY_MS.map((delay) => setTimeout(bump, delay));
    const every = setInterval(bump, FIRST_LOOK_EVERY_MS);
    return () => {
      for (const timer of early) clearTimeout(timer);
      clearInterval(every);
    };
  }, [active]);
  return tick;
}
const NO_SOURCES: readonly ASKGAnswerSource[] = [];
const NO_FOLLOW_UPS: readonly string[] = [];

/** Rate the answer the keyboard is on: the selected one, else the latest. */
const GOOD_ANSWER_KEY = "g";
const BAD_ANSWER_KEY = "b";
/** Send the answer a thumbs down is open on. */
const SHARE_ANSWER_KEY = "s";

/** `hint` is the footer's short form; the row and the pane menu say it in full. */
const FEEDBACK_REASONS: ReadonlyArray<{ reason: ASKGFeedbackReason; label: string; hint: string; title: string; key: string }> = [
  { reason: "wrong", label: "Wrong", hint: "wrong", title: "Reason: Wrong", key: "1" },
  { reason: "slow", label: "Too slow", hint: "slow", title: "Reason: Too Slow", key: "2" },
  { reason: "missing_data", label: "Missing data", hint: "missing", title: "Reason: Missing Data", key: "3" },
  { reason: "other", label: "Other", hint: "other", title: "Reason: Other", key: "4" },
];

/**
 * Exactly what the send carries. The answer goes as written, so whatever it
 * says about the person's holdings goes with it; the rows the tools returned
 * never do. A consent line must not promise less than what is sent.
 */
const SHARE_DISCLOSURE = "Sends your question, this answer as written (it can mention your holdings) and which tools ran, not the data they returned.";

/** True when the only thing that changed between two transcripts is a rating. */
function onlyFeedbackChanged(previous: readonly ASKGTurn[], next: readonly ASKGTurn[]): boolean {
  if (previous === next || previous.length !== next.length) return false;
  return previous.every((turn, index) => {
    const other = next[index];
    if (!other) return false;
    if (turn === other) return true;
    const { feedback: _before, ...rest } = turn;
    const { feedback: _after, ...otherRest } = other;
    return (Object.keys(rest) as Array<keyof typeof rest>).every((key) => rest[key] === otherRest[key]);
  });
}

/** The timeline stop an answer's rating sits on, beside the tool rows. */
function answerStopId(turnId: string): string {
  return `answer:${turnId}`;
}

/**
 * The rating under a finished answer: two quiet thumbs, and after a thumbs
 * down the reasons and the one action that sends the answer, with a line that
 * says what goes and what never does. Keys show beside the thumbs on the
 * answer the keyboard would rate.
 */
function AnswerFeedback({
  feedback,
  width,
  keysShown,
  followUpOpen,
  selected,
  selectedRowRef,
  onRate,
  onReason,
  onShare,
}: {
  feedback: ASKGTurnFeedback | undefined;
  width: number;
  /** This is the answer `g` and `b` rate. */
  keysShown: boolean;
  followUpOpen: boolean;
  selected: boolean;
  selectedRowRef: (node: BoxRenderable | null) => void;
  onRate: (rating: ASKGFeedbackRating) => void;
  onReason: (reason: ASKGFeedbackReason) => void;
  onShare: () => void;
}) {
  const colors = useThemeColors();
  const rating = feedback?.rating ?? null;
  const sharing = feedback?.pending === "share";
  return (
    <Box ref={selected ? selectedRowRef : undefined} flexDirection="column" paddingTop={1}>
      <Box flexDirection="row" height={1} alignItems="center">
        <IconButton
          icon="thumbs-up"
          label="Good answer"
          shortcut={keysShown ? GOOD_ANSWER_KEY : undefined}
          pressed={rating === "up"}
          onPress={() => onRate("up")}
        />
        {keysShown ? <Text fg={colors.textMuted}>{`${GOOD_ANSWER_KEY} `}</Text> : null}
        <IconButton
          icon="thumbs-down"
          label="Bad answer"
          shortcut={keysShown ? BAD_ANSWER_KEY : undefined}
          pressed={rating === "down"}
          onPress={() => onRate("down")}
        />
        {keysShown ? <Text fg={colors.textMuted}>{BAD_ANSWER_KEY}</Text> : null}
        {feedback?.shared ? <Text fg={colors.textMuted}>{"  "}{t("Sent to Gloom")}</Text> : null}
      </Box>
      {followUpOpen ? (
        <Box flexDirection="column" paddingLeft={1}>
          <Box flexDirection="row" flexWrap="wrap">
            {FEEDBACK_REASONS.map((entry) => (
              <Box key={entry.reason} flexDirection="row" height={1} marginRight={2}>
                <Button
                  label={entry.label}
                  variant="ghost"
                  compact
                  active={feedback?.reason === entry.reason}
                  selected={feedback?.reason === entry.reason}
                  shortcut={entry.key}
                  onPress={() => onReason(entry.reason)}
                />
              </Box>
            ))}
          </Box>
          <Box flexDirection="row" height={1}>
            <Button
              label={sharing ? "Sending\u2026" : "Send this answer to Gloom"}
              variant="secondary"
              compact
              disabled={sharing}
              shortcut={SHARE_ANSWER_KEY}
              onPress={onShare}
            />
          </Box>
          <Prose
            text={t(feedback?.shareFailed ? "Could not send: Gloom no longer has this answer." : SHARE_DISCLOSURE)}
            width={Math.max(10, width - 1)}
            color={colors.textMuted}
            figures={false}
          />
        </Box>
      ) : null}
    </Box>
  );
}

/** The answer reads its citations as links, and only them: a link the model wrote stays text. */
function isSourceLink(href: string): boolean {
  return href.startsWith(SOURCE_LINK_SCHEME) || href.startsWith(CITED_LINK_SCHEME);
}

/** A citation is pressed when its source opens a pane. */
function opensSource(href: string): boolean {
  return href.startsWith(SOURCE_LINK_SCHEME);
}

/**
 * Rows the confirmation's preview always gets. It takes every line it has
 * while the conversation keeps its slice, so an order shows its size and
 * price, not only its symbol and side.
 */
const MIN_PREVIEW_LINES = 4;

function confirmationPreviewRows(row: ASKGToolRow, room: number): number {
  return Math.min(previewLines(row.preview).length, Math.max(MIN_PREVIEW_LINES, room));
}

/** The title row, then the preview, then the buttons under a blank row. */
function confirmationBlockHeight(previewRows: number): number {
  return 3 + previewRows;
}

function ConfirmationPrompt({
  row,
  previewRows,
  width,
  onApprove,
  onDecline,
}: {
  row: ASKGToolRow;
  previewRows: number;
  width: number;
  onApprove: () => void;
  onDecline: () => void;
}) {
  const colors = useThemeColors();
  const lines = previewLines(row.preview).slice(0, previewRows);
  return (
    // Marked so no assistant's UI call can press Approve here (terminal-relay/policy.ts).
    <RemoteUiScope scope={ASKG_PROMPT_SCOPE}>
      <Box
        flexDirection="column"
        flexShrink={0}
        paddingX={1}
        height={confirmationBlockHeight(lines.length)}
        backgroundColor={colors.panel}
      >
        <Box flexDirection="row" height={1}>
          {row.confirmTitle ? (
            // A UI action: the control it presses, by label and role.
            <ClippedText fg={colors.warning} attributes={TextAttributes.BOLD} text={tf("{action}?", { action: row.confirmTitle })} width={Math.max(10, width - 2)} cut={truncateWithEllipsis} />
          ) : (
            <>
              <Text fg={colors.warning} attributes={TextAttributes.BOLD}>{tf("Approve {tool}?", { tool: toolTitle(row.name) })}</Text>
              <Text fg={colors.textDim}>
                {`  ${changeLabel(row)}${row.argumentSummary ? ` · ${row.argumentSummary}` : ""}`}
              </Text>
            </>
          )}
        </Box>
        {lines.map((line, index) => (
          <Box key={index} height={1}>
            <ClippedText fg={colors.text} text={line} width={Math.max(10, width - 2)} cut={truncateWithEllipsis} />
          </Box>
        ))}
        <Box flexDirection="row" height={2} paddingTop={1}>
          <Button label="Approve" variant="primary" shortcut="y" onPress={onApprove} />
          <Box width={2} />
          <Button label="Decline" shortcut="n" onPress={onDecline} />
        </Box>
      </Box>
    </RemoteUiScope>
  );
}

/** The first look: what to ask, and three questions that ask themselves. */
function ASKGWelcome({
  examples,
  width,
  selectedIndex,
  onAsk,
}: {
  examples: string[];
  width: number;
  selectedIndex: number | null;
  onAsk: (question: string) => void;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  return (
    <Box flexDirection="column" paddingTop={1}>
      <EmptyState
        title={t("Ask about your portfolio, a ticker or the market.")}
        hint={t("Gloom reads your panes and data to answer, and lists each source it used.")}
      />
      {/* The empty state's actions: each sends its question. A terminal
          button has no border, so a blank row keeps the three apart. */}
      <Box flexDirection="column" alignItems="flex-start" paddingTop={1} gap={nativePaneChrome ? 0.5 : 1}>
        {examples.map((question, index) => (
          <Button
            key={question}
            label={nativePaneChrome ? question : truncateWithEllipsis(question, Math.max(10, width - 4))}
            variant="ghost"
            active={selectedIndex === index}
            onPress={() => onAsk(question)}
          />
        ))}
      </Box>
    </Box>
  );
}

/** A pane the answer placed, where this client draws panes and the words name one it has; nothing otherwise. */
function AnswerPaneBlock({
  words,
  blockId,
  width,
  readPane,
  getConfig,
  onNotice,
}: {
  words: string;
  blockId: string;
  width: number;
  readPane: (words: string) => ASKGAnswerPane | null;
  getConfig: () => AppConfig;
  onNotice: (message: string) => void;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const pane = nativePaneChrome ? readPane(words) : null;
  return pane ? <AnswerPane pane={pane} blockId={blockId} width={width} getConfig={getConfig} onNotice={onNotice} /> : null;
}

function TurnView({
  turn,
  width,
  latest,
  rateable,
  feedbackSelected,
  feedbackKeysShown,
  feedbackFollowUpOpen,
  selectedRowRef,
  catalog,
  openTicker,
  tools,
  research,
  sources,
  followUps,
  displayContext,
  onOpenSource,
  onAskFollowUp,
  onRetry,
  onUpgrade,
  onRate,
  onReason,
  onShare,
  readPane,
  getConfig,
  onNotice,
}: {
  turn: ASKGTurn;
  width: number;
  /** The last turn: its Retry and Upgrade answer the pane's keys. */
  latest: boolean;
  /** The answer shows the rating control. */
  rateable: boolean;
  /** The keyboard is on this answer's rating. */
  feedbackSelected: boolean;
  feedbackKeysShown: boolean;
  feedbackFollowUpOpen: boolean;
  selectedRowRef: (node: BoxRenderable | null) => void;
  catalog: ReturnType<typeof useInlineTickers>["catalog"];
  openTicker: (symbol: string) => void;
  /** The turn's tool timeline. */
  tools: ReactNode;
  research: ReactNode;
  /** What the answer cites, or the reads behind it when it cites none. */
  sources: readonly ASKGAnswerSource[];
  /** Questions to ask next: only the newest answer offers them. */
  followUps: readonly string[];
  displayContext: ToolDisplayContext;
  onOpenSource: (source: ASKGAnswerSource) => void;
  onAskFollowUp: (question: string) => void;
  onRetry: () => void;
  onUpgrade: () => void;
  onRate: (rating: ASKGFeedbackRating) => void;
  onReason: (reason: ASKGFeedbackReason) => void;
  onShare: () => void;
  /** The pane a tag's words name, or null when this app draws none for them. */
  readPane: (words: string) => ASKGAnswerPane | null;
  getConfig: () => AppConfig;
  onNotice: (message: string) => void;
}) {
  const colors = useThemeColors();
  // The server holds back the questions to ask next and leaves the blank lines before them, which would open a gap under the answer.
  const answerText = turn.answer.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
  // An answer that places its blocks reads as text and blocks in the order written; any other is its text, with its blocks under it.
  const streaming = turn.status === "streaming";
  const segments = useMemo(
    () => (turn.placed ? answerSegments(answerText, turn.artifacts, streaming) : null),
    [answerText, streaming, turn.artifacts, turn.placed],
  );
  // A citation opens its source and shows its chip's number; one that opens nothing stays text.
  const answer = useMemo(() => linkCitations(answerText, sources), [answerText, sources]);
  const segmentTexts = useMemo(
    () => segments?.map((segment) => (segment.kind === "text" ? linkCitations(segment.text, sources) : "")) ?? null,
    [segments, sources],
  );
  const openLink = useCallback((href: string) => {
    const ref = sourceRefFromHref(href);
    const source = ref === null ? undefined : sources.find((entry) => entry.ref === ref);
    if (source) onOpenSource(source);
  }, [onOpenSource, sources]);
  const finished = turn.status === "complete" && answerText.length > 0;
  // The desktop and the web wrap the answer in CSS, in the reading column; a
  // table is laid out in characters, so it is fitted to that column's measure.
  const { nativePaneChrome } = useUiCapabilities();
  // The Ask tab's column is as wide as its blocks are; its prose is set in reading type.
  const fullView = useAskFullView();
  const columnWidth = nativePaneChrome && !fullView ? Math.min(width, READER_MEASURE_CHARACTERS) : width;
  // A chart or a table is laid out in cells, so it takes the cells that column has.
  const blockColumn = useBlockColumn(columnWidth);
  // A table typed into the answer is laid out in characters. The tab's prose is set in the reading face,
  // so there the table takes the app's face in a frame of its own, and the cells that frame leaves it.
  const answerWidth = fullView ? Math.max(24, blockColumn.width - ANSWER_BLOCK_INSET_CELLS) : columnWidth;
  const proseStyle = fullView ? ASK_PROSE_STYLE : undefined;
  const tableStyle = fullView ? ANSWER_TABLE_STYLE : undefined;
  // The Ask tab sets the sentence the answer opens on apart, as the answer.
  const lead = useMemo(() => {
    if (!fullView) return null;
    const first = segments ? segments[0] : null;
    if (segments && first?.kind !== "text") return null;
    const text = segments ? segmentTexts?.[0] ?? "" : answer;
    return answerLead(text, !!segments && segments.length > 1);
  }, [answer, fullView, segmentTexts, segments]);
  const prose = (text: string, key?: number) => (text ? (
    <Box key={key} paddingTop={1} style={proseStyle}>
      <MarkdownText
        text={text}
        lineWidth={answerWidth}
        tableStyle={tableStyle}
        headingStyle={fullView ? ASK_HEADING_STYLE : undefined}
        catalog={catalog}
        textColor={colors.text}
        openTicker={openTicker}
        onOpenLink={openLink}
        readsLink={isSourceLink}
        linkChips
        linkOpens={opensSource}
        badgeLogos
        colorMoves
        // The tab's bold lead-ins stand out of the body, and its list items sit apart.
        strongColor={fullView ? colors.textBright : undefined}
        listGap={fullView ? ASK_LIST_GAP : undefined}
      />
    </Box>
  ) : null);
  const leadCard = lead ? (
    <Box key="lead" paddingTop={1} flexShrink={0}>
      <Box flexDirection="column" data-gloom-role="askg-lead" style={ANSWER_LEAD_STYLE}>
        <MarkdownText
          text={lead.lead}
          catalog={catalog}
          textColor={colors.textBright}
          openTicker={openTicker}
          onOpenLink={openLink}
          readsLink={isSourceLink}
          linkChips
          linkOpens={opensSource}
          badgeLogos
          colorMoves
        />
      </Box>
    </Box>
  ) : null;
  return (
    <Box flexDirection="column" paddingTop={fullView ? 2 : 1}>
      {blockColumn.rule}
      <TurnQuestion text={turn.prompt} width={width} />
      {tools}
      {segments ? segments.map((segment, index) => (segment.kind === "text" ? (
        index === 0 && lead
          ? <Fragment key={index}>{leadCard}{prose(lead.rest)}</Fragment>
          : prose(segmentTexts?.[index] ?? segment.text, index)
      ) : segment.kind === "pane" ? (
        <AnswerPaneBlock
          key={`pane:${segment.words}`}
          words={segment.words}
          blockId={`${turn.id}:${index}`}
          width={blockColumn.width}
          readPane={readPane}
          getConfig={getConfig}
          onNotice={onNotice}
        />
      ) : (
        <PlacedBlock key={index} segment={segment} width={blockColumn.width} openTicker={openTicker} />
      ))) : answerText ? (
        lead ? <>{leadCard}{prose(lead.rest)}</> : prose(answer)
      ) : null}
      {!segments && turn.artifacts ? (
        <AnswerArtifacts
          artifacts={turn.artifacts}
          width={blockColumn.width}
          openTicker={openTicker}
        />
      ) : null}
      {turn.status === "streaming" ? <TurnProgress turn={turn} width={width} /> : null}
      {finished ? (
        <AnswerSources
          sources={sources}
          citations={turn.artifacts?.citations}
          readNothing={answerReadNothing(turn)}
          width={width}
          context={displayContext}
          onOpen={onOpenSource}
        />
      ) : null}
      {finished && research}
      {finished ? <AnswerFollowUps questions={followUps} width={width} onAsk={onAskFollowUp} /> : null}
      {rateable ? (
        <AnswerFeedback
          feedback={turn.feedback}
          width={width}
          keysShown={feedbackKeysShown}
          followUpOpen={feedbackFollowUpOpen}
          selected={feedbackSelected}
          selectedRowRef={selectedRowRef}
          onRate={onRate}
          onReason={onReason}
          onShare={onShare}
        />
      ) : null}
      {turn.status === "cancelled" ? (
        <Box flexDirection="row" paddingTop={1} gap={2}>
          <Text fg={colors.textMuted}>{t("Stopped.")}</Text>
          {latest ? <Button label="Ask again" variant="ghost" compact shortcut="r" onPress={onRetry} /> : null}
        </Box>
      ) : null}
      {turn.error ? (
        <Box flexDirection="column" paddingTop={1}>
          {/* A failure that loses its tail tells the user nothing, so it wraps
              rather than running off the edge of the pane. */}
          <Prose
            text={describeASKGError(turn.error)}
            width={width}
            // Running out of questions is a state, said again in the footer, not a failure.
            color={turn.error.code === "daily_turn_cap" ? colors.textDim : colors.negative}
            figures={false}
          />
          {/* A row of its own, so the desktop draws a button rather than a bar. */}
          {turn.error.code === "tier_required" || upgradeLiftsCap(turn.error) ? (
            <Box flexDirection="row" paddingTop={1}>
              <Button label="Upgrade to Pro" variant="primary" shortcut={latest ? UPGRADE_KEY : undefined} onPress={onUpgrade} />
            </Box>
          ) : canRetryASKGError(turn.error) ? (
            <Box flexDirection="row" paddingTop={1}>
              <Button label="Retry" variant="primary" shortcut={latest ? "r" : undefined} onPress={onRetry} />
            </Box>
          ) : null}
        </Box>
      ) : null}
    </Box>
  );
}

export function ASKGPane(props: PaneProps) {
  useAppLanguage();
  const version = useSyncExternalStore(subscribeVerifiedCloudSession, getVerifiedCloudSessionVersion, getVerifiedCloudSessionVersion);
  return <ASKGAccountPane key={version} {...props} cloudSession={getVerifiedCloudSession()} version={version} />;
}

/**
 * The cards of one request to the signal feed (signal-feed.ts): asked with the tickers alone, while the first look has
 * the keyboard. An answer stands for half an hour, so coming back to the tab does not ask again.
 */
function useAskSignalFeed(body: string | null, reads: boolean, cloudSession: VerifiedCloudSession | null): readonly AskFeedCard[] {
  const scope = useCloudDisplayScope();
  const [answer, setAnswer] = useState<{ scope: string; body: string; at: number; cards: readonly AskFeedCard[] } | null>(null);
  const answerRef = useRef(answer);
  answerRef.current = answer;
  useEffect(() => {
    if (!scope || !body || !cloudSession) {
      setAnswer(null);
      return;
    }
    if (!reads) return;
    const abort = new AbortController();
    const read = () => {
      if (cloudSession.signal.aborted) return;
      const held = answerRef.current;
      if (held && held.scope === scope && held.body === body && Date.now() - held.at < SIGNAL_FEED_EVERY_MS) return;
      loadAskSignalFeed(body, abort.signal).then((cards) => {
        if (!abort.signal.aborted) setAnswer({ scope, body, at: Date.now(), cards });
      }, (error: unknown) => {
        if (abort.signal.aborted) return;
        setAnswer({ scope, body, at: Date.now(), cards: NO_FEED });
        logFailure("cloud.askg.first-look", "Reading the signals in the first look's names failed")(error);
      });
    };
    read();
    const timer = setInterval(read, FIRST_LOOK_PRICES_EVERY_MS);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [body, cloudSession, reads, scope]);
  return answer && answer.scope === scope && answer.body === body ? answer.cards : NO_FEED;
}

function ASKGAccountPane({ paneId, focused, width, height, cloudSession, version }: PaneProps & {
  cloudSession: VerifiedCloudSession | null;
  version: number;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const fullView = !!nativePaneChrome && paneId === ASKG_FULL_VIEW_PANE_ID;
  const dispatch = useAppDispatch();
  const planAccess = usePlanAccess();
  const accountReady = cloudSession !== null;
  const remoteHandler = useRemoteControlHandler();
  const config = usePaneAppConfig();
  const activeSymbol = useAppSelector((state) => state.recentTickers[0] ?? null);
  const { pinTicker } = usePluginTickerActions();
  const { openCommandBar, notify } = usePluginAppActions();
  const dialog = useDialog();
  const rendererHost = useRendererHost();

  // Read when a question is sent, so portfolio and ticker changes do not re-render the pane.
  const getAppState = useAppGetState();

  // The conversation belongs to the pane, not to this drawing of it: docking
  // or floating the pane mounts it again, and it picks the conversation up
  // where it was (see `usePaneSession`).
  const session = usePaneSession(
    "askg:conversation",
    () => createASKGPaneSession({
      config,
      remoteHandler,
      getAppState,
      dispatch,
      context: { symbol: activeSymbol, paneId },
    }, {}, cloudSession),
    disposeASKGPaneSession,
    paneId,
  );
  session.bindings.config = config;
  session.bindings.remoteHandler = remoteHandler;
  session.bindings.getAppState = getAppState;
  session.bindings.dispatch = dispatch;
  session.bindings.context = { symbol: activeSymbol, paneId };

  // The pane the conversation on screen is about, read whenever a question
  // goes so every turn of it carries the pane.
  const [attached, setAttachedState] = usePaneSessionState<ASKGAttachedPane | null>("askg:attached", null, paneId);
  const attachedRef = session.attached;
  const setAttached = useCallback((next: ASKGAttachedPane | null) => {
    attachedRef.current = next;
    setAttachedState(next);
  }, [attachedRef, setAttachedState]);

  const state: ASKGConversationState = useSyncExternalStore(
    useCallback((listener) => session.subscribe(listener), [session]),
    useCallback(() => session.getState(), [session]),
    useCallback(() => session.getState(), [session]),
  );
  const controller = session.controller;
  const inputCaptureOwnerRef = useRef({});

  // What is in the composer and which row of the conversation the keyboard is
  // on go with the conversation, so a dock change leaves them where they were.
  // Signing in can remount the entire pane. Only a guest draft crosses that
  // boundary, in memory for this pane and the very next verified session.
  const guestDraft = usePaneSession(
    "askg-ui:guest-draft", () => ({ text: "", forVersion: -1 }), undefined, paneId,
  );
  const [inputValue, setInputValue] = usePaneSessionState("askg:draft", () =>
    accountReady && guestDraft.forVersion === version ? guestDraft.text : "", paneId);
  useLayoutEffect(() => {
    if (accountReady) {
      guestDraft.text = "";
      guestDraft.forVersion = -1;
    } else if (!planAccess.signedIn) {
      guestDraft.text = inputValue;
      guestDraft.forVersion = version + 1;
    }
  }, [accountReady, guestDraft, inputValue, planAccess.signedIn, version]);
  const [inputFocused, setInputFocused] = useState(false);
  // A tool row or a turn's folded calls; j/k walk them.
  const [selectedId, setSelectedId] = usePaneSessionState<string | null>("askg:selected", null, paneId);
  const [expandedToolCallId, setExpandedToolCallId] = usePaneSessionState<string | null>("askg:expanded", null, paneId);
  const [openGroups, setOpenGroups] = usePaneSessionState<ReadonlySet<string>>("askg:open-groups", () => new Set(), paneId);
  // The answer whose thumbs down shows its reasons and the send action.
  const [feedbackFollowUpTurnId, setFeedbackFollowUpTurnId] = usePaneSessionState<string | null>("askg:feedback-follow-up", null, paneId);
  // Keep selection attached to the finding when a quote or a feed page arrives.
  const [signalId, setSignalId] = useState<string | null>(null);
  const [exampleIndex, setExampleIndex] = useState<number | null>(null);
  const inputRef = useRef<TextareaRenderable | null>(null);
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  usePaneScrollPosition(scrollRef, "askg:scroll", state.turns[0]?.id, "end");
  const takesRequests = fullView || !askFullViewOffered(config);
  const questionRequest = useSyncExternalStore(askgQuestionHandoff.subscribe, askgQuestionHandoff.getSnapshot);
  const attachmentRequest = useSyncExternalStore(askgAttachmentHandoff.subscribe, askgAttachmentHandoff.getSnapshot);
  const queuedQuestion = takesRequests ? questionRequest?.value ?? null : null;
  // A question asked behind the sign-in wall is offered the functions that answer it without an account.
  const wallFunctions = useWallQuestionFunctions(accountReady ? null : queuedQuestion);
  const commandBarKey = useCommandBarShortcut();
  // The conversation list is a drawer: open only while it has the keyboard or
  // the pointer, so it never takes the left of the pane unasked.
  const [sidebarFocused, setSidebarFocused] = useState(false);
  // The row the keyboard is on while the sidebar has focus. Arrows move it and
  // Enter opens it, so walking the list does not load a transcript per keypress.
  const [sidebarCursorId, setSidebarCursorId] = useState<string | null>(null);
  const [sidebarSearchQuery, setSidebarSearchQuery] = useState("");
  const [sidebarSearchFocused, setSidebarSearchFocused] = useState(false);
  const [sidebarSearchFocusToken, setSidebarSearchFocusToken] = useState(0);
  const [serverSearch, setServerSearch] = useState<{ query: string; items: ASKGConversationSummary[] } | null>(null);
  const [sidebarSearching, setSidebarSearching] = useState(false);
  // The expanded result's rows have the keyboard: j/k walk them and Enter
  // opens one. x moves in, Esc comes back to the timeline.
  const [resultFocused, setResultFocused] = useState(false);
  // A conversation that could not be loaded: its failure takes the body until
  // anything else is opened or asked.
  const [openFailure, setOpenFailure] = useState<{ conversationId: string; message: string } | null>(null);
  const openRequestRef = useRef(0);
  // The conversation a press asked for, from the press until it is on screen:
  // its row is marked at once, and the body says it is loading once that has taken a moment.
  const [openingRequest, setOpeningRequest] = useState<{ id: string; session: VerifiedCloudSession } | null>(null);
  const openingId = openingRequest && openingRequest.session === cloudSession ? openingRequest.id : null;
  const [openingWaits, setOpeningWaits] = useState(false);
  useEffect(() => {
    setOpeningWaits(false);
    if (!openingId) return;
    const timer = setTimeout(() => setOpeningWaits(true), OPENING_GRACE_MS);
    return () => clearTimeout(timer);
  }, [openingId]);

  const conversations = useSyncExternalStore(
    useCallback((listener) => askgConversationListStore.subscribe(listener), []),
    useCallback(() => askgConversationListStore.getSnapshot(), []),
    useCallback(() => askgConversationListStore.getSnapshot(), []),
  );
  const liveRuns = useSyncExternalStore(
    askgLiveRuns.subscribe,
    askgLiveRuns.getSnapshot,
    askgLiveRuns.getSnapshot,
  );
  const allConversations = useMemo<ASKGConversationListItem[]>(
    () => mergeConversationsWithLiveRuns(conversations.conversations, liveRuns),
    [conversations.conversations, liveRuns],
  );
  const trimmedSearch = sidebarSearchQuery.trim();
  const extraSearchText = useCallback((id: string) => {
    const live = askgLiveRuns.searchText(id);
    const cached = askgConversationListStore.keptTranscriptText(id);
    return live && cached ? `${live}\n${cached}` : live || cached;
  }, []);

  // Debounced server-side search covers full message text across stored conversations;
  // instant local filtering keeps the list responsive on every keystroke and on older servers.
  useEffect(() => {
    if (!trimmedSearch || !cloudSession || cloudSession.signal.aborted) {
      setServerSearch(null);
      setSidebarSearching(false);
      return;
    }
    setSidebarSearching(true);
    const abort = new AbortController();
    const timer = setTimeout(() => {
      askgConversationListStore.search(trimmedSearch, abort.signal).then((result) => {
        if (abort.signal.aborted) return;
        setServerSearch(result.searched ? { query: trimmedSearch, items: result.items } : null);
        setSidebarSearching(false);
      }).catch((error: unknown) => {
        if (abort.signal.aborted) return;
        setSidebarSearching(false);
        logFailure("cloud.askg.pane", "Search conversations failed")(error);
      });
    }, SIDEBAR_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [cloudSession, trimmedSearch]);

  const visibleConversations = useMemo<ASKGConversationListItem[]>(() => {
    if (!trimmedSearch) return allConversations;
    const localMatches = filterConversations(allConversations, trimmedSearch, extraSearchText);
    if (!serverSearch || serverSearch.query !== trimmedSearch) return localMatches;
    const serverIds = new Set(serverSearch.items.map((item) => item.id));
    const matchingRuns = liveRuns.filter((run) => {
      const id = run.conversationId ?? run.id;
      if (serverIds.has(id)) return true;
      return filterConversations(
        [{ id, title: run.title, messageCount: 0, lastMessageAt: null, createdAt: run.updatedAt, updatedAt: run.updatedAt }],
        trimmedSearch,
        extraSearchText,
      ).length > 0;
    });
    const combined = mergeConversationsWithLiveRuns(serverSearch.items, matchingRuns);
    const seen = new Set(combined.map((item) => item.id));
    for (const local of localMatches) {
      if (!seen.has(local.id)) combined.push(local);
    }
    return combined;
  }, [allConversations, extraSearchText, liveRuns, serverSearch, trimmedSearch]);

  // Keep the sidebar cursor attached to a valid row as search filters or a pending id resolves.
  useEffect(() => {
    if (!sidebarFocused) return;
    setSidebarCursorId((current) => {
      if (visibleConversations.length === 0) return null;
      const resolved = current ? askgLiveRuns.resolveId(current) : null;
      if (resolved && visibleConversations.some((row) => row.id === resolved)) return resolved;
      return visibleConversations[0]?.id ?? null;
    });
  }, [sidebarFocused, visibleConversations]);

  useEffect(() => {
    if (!cloudSession || cloudSession.signal.aborted) return;
    askgConversationListStore.ensureLoaded();
  }, [cloudSession]);

  // The newest conversations are the ones gone back to: their transcripts are
  // read when the list arrives, so the first press on one waits for nothing.
  const listRead = conversations.loaded;
  useEffect(() => {
    if (!listRead || !cloudSession || cloudSession.signal.aborted) return;
    const panes = askgDrawsPanes();
    for (const conversation of askgConversationListStore.getSnapshot().conversations.slice(0, READ_AHEAD_ROWS)) {
      askgConversationListStore.readAhead(conversation.id, panes);
    }
  }, [cloudSession, listRead]);

  // The Ask tab: this pane with the window to itself (full-view.ts), its
  // conversations on a rail that stays until it is folded away.
  const [railOpen, setRailOpen] = usePaneSessionState("askg-ui:rail", true, paneId);
  const railFits = width >= ASK_RAIL_MIN_VIEW_CELLS;
  const railShown = fullView && railOpen && railFits;

  // Any stored or live conversation is worth going back to, including the only one when it is not the one on screen.
  const listRoom = allConversations.length > 0 && height >= 8 && (!fullView || railFits);
  const listBeside = shouldShowPaneSidebar(allConversations.length, width, height, 1);
  // The list has the keyboard. In a layout that is also when it is drawn.
  const showSidebar = listRoom && sidebarFocused;
  const listCoversBody = !fullView && showSidebar && !listBeside;
  const sidebarWidth = fullView
    ? (railShown ? askRailWidth(width, conversations.railWidth) : 0)
    : !showSidebar
      ? 0
      : listCoversBody
        ? width
        : getPaneSidebarWidth(width, !!nativePaneChrome, conversations.width);

  const running = isTurnRunning(state);
  // The draft lives only as long as the pane does, and an answer coming in
  // would be cut off: Esc never closes the pane over either.
  usePaneUnsentWork(running || inputValue.trim().length > 0, paneId);
  const confirmation = pendingConfirmation(state);
  // A tool's approval goes first; the pane's question waits behind it.
  const paneConsentPending = attached?.consent === "pending" && !confirmation;

  // Names the profile gives the ids tools take, so a row reads "Interactive
  // Brokers U1234567" rather than the id Gloom passed.
  const displayContext = useMemo<ToolDisplayContext>(() => ({
    collectionName: (id: string) => {
      const portfolio = config.portfolios.find((entry) => entry.id === id);
      if (portfolio) return describePortfolioTab(portfolio, config.brokerInstances);
      return config.watchlists.find((entry) => entry.id === id)?.name ?? null;
    },
    toolTitle: (name: string) => resolveToolPaneTarget(name)?.label ?? null,
  }), [config.brokerInstances, config.portfolios, config.watchlists]);

  // What j/k walk: each turn's tool rows (or their fold), then its answer's rating.
  const timelineIds = useMemo(
    () => state.turns.flatMap((turn) => [
      ...turnTimelineIds(turn, openGroups, fullView),
      ...(canRateTurn(state, turn) ? [answerStopId(turn.id)] : []),
    ]),
    [fullView, openGroups, state],
  );
  const toolRows = useMemo(
    () => state.turns.flatMap((turn) => turn.tools),
    [state.turns],
  );
  const expandedRow = useMemo(
    () => toolRows.find((row) => row.toolCallId === expandedToolCallId) ?? null,
    [expandedToolCallId, toolRows],
  );
  const selectedRow = toolRows.find((row) => row.toolCallId === selectedId) ?? null;
  const selectedGroupTurn = selectedId?.startsWith("group:")
    ? state.turns.find((turn) => toolGroupId(turn.id) === selectedId) ?? null
    : null;
  // The last question is the one a retry would repeat; an older failure is
  // already history the user moved past.
  const retryableTurn = useMemo(() => {
    const turn = activeTurn(state);
    if (!turn) return null;
    if (turn.status === "cancelled") return turn;
    if (turn.status !== "error" || !turn.error) return null;
    return canRetryASKGError(turn.error) ? turn : null;
  }, [state]);
  const needsUpgrade = useMemo(() => {
    const turn = activeTurn(state);
    return turn?.status === "error" && !!turn.error && (turn.error.code === "tier_required" || upgradeLiftsCap(turn.error));
  }, [state]);
  // What to ask next: the newest answer's suggestions, once it is finished.
  const followUps = useMemo(() => {
    const turn = activeTurn(state);
    return turn?.status === "complete" && turn.followUps ? turn.followUps : NO_FOLLOW_UPS;
  }, [state]);

  // Worded for what the profile holds and the prices on hand each time the first look comes up (a new
  // conversation, the pane taking the keyboard again), not again with every tick: the Ask tab stays
  // mounted for hours, and a move worded in the morning is not the afternoon's.
  const firstLook = state.turns.length === 0;
  const [dismissedResearch, dismissResearch] = useState<string>();
  const thread = state.conversationId ?? state.turns[0]?.id;
  // The tab's first look also says what is happening in the person's names, so it looks again while it is up.
  const firstLookTick = useFirstLookClock(fullView && firstLook);
  // It reads the prices of the person's names itself, in one batch as a watchlist's first load is, so what it finds does not
  // wait on a pane that shows them; again every few minutes while it has the keyboard.
  const profileTickers = useAppSelector((appState) => appState.tickers);
  // Ask goes without a broker account kept on this device, and so does its first look: the names it lists, the signals it
  // finds and the tickers it sends for them are the ones Ask may see (broker-scope.ts).
  const brokerAccounts = useAppSelector((appState) => appState.brokerAccounts);
  // A manual portfolio, a watchlist and a search carry no account's name: they count as this account's on a device whose
  // workspace is this account's (account-workspace.ts), and never on one another account or nobody has taken.
  const workspaceOwner = useAccountWorkspaceOwner(getSharedRegistry()?.persistence?.pluginState);
  const ownsWorkspace = askOwnsWorkspace(cloudSession?.accountId, workspaceOwner);
  const askTickers = useMemo(
    () => askAccountTickers(
      profileTickers.values(),
      { brokerInstances: config.brokerInstances, portfolios: config.portfolios },
      { brokerAccounts, accountId: cloudSession?.accountId, workspaceOwner },
    ),
    [brokerAccounts, cloudSession?.accountId, config.brokerInstances, config.portfolios, profileTickers, workspaceOwner],
  );
  const [signalFeedOn, setSignalFeedOn] = usePluginConfigState<boolean>(ASK_SIGNAL_FEED_SETTING, true);
  // What the first look reads (signals.ts): the account's names, what it asked about and opened last, then the market's.
  const recentTickers = useAppSelector((appState) => appState.recentTickers);
  const [askedStored, setAskedStored] = usePluginConfigState<AskedName[]>(ASK_ASKED_NAMES_SETTING, NO_ASKED);
  const askNames = useMemo(() => {
    const now = Date.now();
    if (!fullView) return askgFirstLookNames({ account: askTickers, now });
    const rates = new Map<string, number>();
    const coordinator = getSharedMarketDataCoordinator();
    if (coordinator) {
      const currencies = askTickers.flatMap(({ metadata }) => metadata.positions.map((p) => p.currency || metadata.currency));
      for (const currency of fxRateCurrencies(currencies)) {
        const rate = resolveEntryData(coordinator.getFxEntry(currency));
        if (rate && rate > 0) rates.set(currency, rate);
      }
    }
    const mine = new Set(askTickers.map((ticker) => ticker.metadata.ticker));
    // A name held only where Ask may not look is not read because it was opened either.
    const readable = (symbol: string) => {
      const record = profileTickers.get(symbol);
      return record && (mine.has(symbol) || !record.metadata.positions.some((position) => position.shares !== 0)) ? record : undefined;
    };
    const remembered = ownsWorkspace && signalFeedOn ? storedAsked(askedStored, now) : NO_ASKED;
    const kept = new Set(remembered.map((entry) => entry.symbol));
    const titled = ownsWorkspace && signalFeedOn
      ? askedInTitles(conversations.conversations, [...profileTickers.values(), ...ASK_MARKET_NAMES], [...askTickers, ...ASK_MARKET_NAMES], now)
        .filter((entry) => !kept.has(entry.symbol))
      : NO_ASKED;
    return askgFirstLookNames({
      account: askTickers,
      rates,
      asked: [...remembered, ...titled].sort((a, b) => b.at - a.at),
      recent: ownsWorkspace ? recentTickers.filter((symbol) => readable(symbol)) : [],
      recordOf: (symbol) => profileTickers.get(symbol),
      market: ASK_MARKET_NAMES,
      now,
    });
    // Read again with the first look's clock, so a question a month old stops counting on a tab left open.
  }, [askTickers, askedStored, conversations.conversations, firstLookTick, fullView, ownsWorkspace, profileTickers, recentTickers, signalFeedOn]);
  const lookups = useMemo(() => firstLookRequests(fullView && signalFeedOn, askNames, ASK_MARKET_NAMES), [askNames, fullView, signalFeedOn]);
  // Off, the names asked about are not kept either, and on, none is kept past its month: what Ask sends says both.
  useEffect(() => {
    if (!ownsWorkspace || !Array.isArray(askedStored) || askedStored.length === 0) return;
    const kept = signalFeedOn ? storedAsked(askedStored, Date.now()) : NO_ASKED;
    if (kept.length !== askedStored.length) setAskedStored(kept);
  }, [askedStored, firstLookTick, ownsWorkspace, setAskedStored, signalFeedOn]);
  const [firstLookPrices, setFirstLookPrices] = useState(0);
  const readsFirstLook = firstLook && focused;
  useEffect(() => {
    if (!readsFirstLook || !lookups?.instruments.length || !cloudSession) return;
    const coordinator = getSharedMarketDataCoordinator();
    if (!coordinator) return;
    let live = true;
    const read = () => {
      if (cloudSession.signal.aborted) return;
      coordinator.loadQuotesBatch(lookups.instruments).then(() => {
        if (live) setFirstLookPrices((count) => count + 1);
      }, logFailure("cloud.askg.first-look", "Reading the prices of the profile's names failed"));
    };
    read();
    const timer = setInterval(read, FIRST_LOOK_PRICES_EVERY_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [cloudSession, lookups, readsFirstLook]);
  // The signals from Gloom's data (signal-feed.ts), for the person's names and for the market's: read together.
  const ownFeed = useAskSignalFeed(lookups?.feedBody ?? null, readsFirstLook, cloudSession);
  const moreFeed = useAskSignalFeed(lookups?.moreBody ?? null, readsFirstLook, cloudSession);
  const marketFeed = useAskSignalFeed(lookups?.marketBody ?? null, readsFirstLook, cloudSession);
  const signalFeedCards = useMemo(() => [...ownFeed, ...moreFeed, ...marketFeed], [marketFeed, moreFeed, ownFeed]);
  const firstLookOffer = useMemo(() => {
    const appState = getAppState();
    const coordinator = getSharedMarketDataCoordinator();
    const quoteOf = (ticker: TickerRecord) => {
      const { ticker: symbol, exchange } = ticker.metadata;
      const stored = appState.financials.get(symbol)?.quote;
      const quote = stored ?? (coordinator ? resolveEntryData(coordinator.getQuoteEntry({ symbol, exchange })) : null);
      // One move is shown for the whole holding, even when several accounts own it.
      for (const lot of ticker.metadata.positions) {
        if (lot.shares !== 0 && !portfolioQuote(ticker, quote, lot.portfolio)) return null;
      }
      return quote;
    };
    const now = Date.now();
    // Signals and names are the tab's: a pane's first look has no room for them.
    const signals = fullView
      ? askgSignals({
        names: askNames,
        quoteOf,
        nextEarningsOf: (ticker) => appState.financials.get(ticker.metadata.ticker)?.nextEarnings ?? null,
        now,
        feed: signalFeedCards,
      })
      : NO_SIGNALS;
    const source = { config: appState.config, tickers: askTickers, activeSymbol, quoteOf, now };
    const starters: AskStarter[] = fullView
      ? askgStarterCards({
        ...source,
        recordOf: (symbol) => appState.tickers.get(symbol),
        market: ASK_MARKET,
        nextEarningsOf: (ticker) => appState.financials.get(ticker.metadata.ticker)?.nextEarnings ?? null,
        names: askNames,
        taken: new Set(signals.map((signal) => signal.symbol.toUpperCase())),
      })
      : askgStarters(source).map((question) => ({ question }));
    return { starters, signals, names: fullView ? askgNames(askNames) : NO_NAMES };
  }, [activeSymbol, askNames, askTickers, config.watchlists, firstLook, firstLookPrices, firstLookTick, focused, fullView, getAppState, signalFeedCards]);
  // A profile that holds nothing, in any account, is told what its positions would add (first-look.tsx), until it holds
  // something or the person hides the card. Not before the profile is read, when every profile looks empty.
  const profileRead = useAppSelector((appState) => appState.initialized);
  const holdsNothing = useMemo(() => {
    for (const ticker of profileTickers.values()) {
      if (ticker.metadata.positions.some((position) => position.shares !== 0)) return false;
    }
    return true;
  }, [profileTickers]);
  const [positionsCardOn, setPositionsCardOn] = usePluginConfigState<boolean>(ASK_POSITIONS_CARD_SETTING, true);
  const positionsImport = usePositionsImport({ activePortfolio: null, onImported: ignoreImported });
  const offersBroker = brokerAddOffered(config.disabledPlugins);
  const positionsOffer = useMemo<AskPositionsOffer | null>(() => (
    fullView && profileRead && holdsNothing && positionsCardOn
      ? { onConnect: offersBroker ? startBrokerAdd : null, onImport: positionsImport.start, onHide: () => setPositionsCardOn(false) }
      : null
  ), [fullView, holdsNothing, offersBroker, positionsCardOn, positionsImport.start, profileRead, setPositionsCardOn]);
  const profileExamples = useMemo(() => firstLookOffer.starters.map((starter) => starter.question), [firstLookOffer.starters]);
  // With a pane attached, the question in the field is about it; the examples are not.
  const examples = attached ? NO_EXAMPLES : profileExamples;

  // Anything opened or asked since takes the body back from a conversation
  // that failed to load, and a load still out no longer shows its failure.
  const dropOpenFailure = useCallback(() => {
    openRequestRef.current += 1;
    setOpenFailure(null);
    setOpeningRequest(null);
  }, []);

  const ask = useCallback((question: string) => {
    const trimmed = question.trim();
    if (!trimmed) return;
    dropOpenFailure();
    // What is kept of this conversation ends before the question.
    const asked = session.getState().conversationId;
    if (asked) askgConversationListStore.forgetTranscript(asked);
    session.controller.ask(trimmed).catch(logFailure("cloud.askg.pane", "Ask Gloom failed"));
  }, [dropOpenFailure, session]);

  const focusInput = useCallback(() => {
    setSignalId(null);
    setInputFocused(true);
    setExampleIndex(null);
    setResultFocused(false);
    setSidebarFocused(false);
    setSidebarSearchFocused(false);
    setSidebarCursorId(null);
    dispatch({ type: "SET_INPUT_CAPTURED", captured: true, owner: inputCaptureOwnerRef.current });
    inputRef.current?.focus?.();
  }, [dispatch]);

  const blurInput = useCallback(() => {
    setInputFocused(false);
    dispatch({ type: "SET_INPUT_CAPTURED", captured: false, owner: inputCaptureOwnerRef.current });
  }, [dispatch]);

  const focusedRef = useRef(focused);
  focusedRef.current = focused;

  // Asking from anywhere but the composer (an example, Retry) hands the
  // keyboard back to it, so what is typed next is the follow-up and never a
  // string of shortcuts. A click on the desktop would otherwise leave the
  // keyboard on the button it pressed.
  const askAndCompose = useCallback((question: string) => {
    ask(question);
    if (focusedRef.current) focusInput();
  }, [ask, focusInput]);
  const retryAndCompose = useCallback((turnId: string) => {
    dropOpenFailure();
    const asked = session.getState().conversationId;
    if (asked) askgConversationListStore.forgetTranscript(asked);
    session.controller.retryTurn(turnId).catch(logFailure("cloud.askg.pane", "Retry Ask Gloom failed"));
    if (focusedRef.current) focusInput();
  }, [dropOpenFailure, focusInput, session]);

  const resetTimeline = useCallback(() => {
    setSelectedId(null);
    setExpandedToolCallId(null);
    setOpenGroups(new Set());
    setExampleIndex(null);
    setFeedbackFollowUpTurnId(null);
    dropOpenFailure();
  }, [dropOpenFailure]);

  /**
   * Puts a conversation in the body; one that cannot be loaded leaves its
   * failure there. Live or background-running conversations re-attach directly
   * without cancelling or waiting on a server round trip.
   */
  const showConversation = useCallback(async (conversationId: string) => {
    if (!cloudSession || cloudSession.signal.aborted) return;
    const targetId = askgLiveRuns.resolveId(conversationId);
    const ownerPaneId = askgLiveRuns.ownerPaneId(targetId);
    if (ownerPaneId && ownerPaneId !== paneId) {
      if (ownerPaneId === ASKG_FULL_VIEW_PANE_ID) {
        openAskFullView();
      } else {
        const currentState = getAppState();
        if (findPaneInstance(currentState.config.layout, ownerPaneId)) {
          dispatch({ type: "FOCUS_PANE", paneId: ownerPaneId });
        } else {
          const layoutIndex = currentState.config.layouts.findIndex((saved) => !!findPaneInstance(saved.layout, ownerPaneId));
          if (layoutIndex >= 0) {
            dispatch({ type: "SWITCH_LAYOUT", index: layoutIndex });
            dispatch({ type: "FOCUS_PANE", paneId: ownerPaneId });
          } else {
            notify({ body: "This conversation is already open in another Ask Gloom pane.", type: "info" });
          }
        }
      }
      return;
    }
    if (session.openLiveConversation(targetId)) {
      resetTimeline();
      setAttached(null);
      return;
    }
    if (targetId === session.getState().conversationId) {
      dropOpenFailure();
      return;
    }
    const panes = askgDrawsPanes();
    const request = ++openRequestRef.current;
    const stillWanted = () => !cloudSession.signal.aborted && request === openRequestRef.current;
    setOpeningRequest({ id: targetId, session: cloudSession });
    const kept = askgConversationListStore.keptTranscript(targetId, panes);
    let conversation: Awaited<ReturnType<typeof apiClient.askg.loadConversation>>;
    if (kept) {
      // The marked row is drawn before the transcript is laid out.
      await afterPaint();
      conversation = kept;
    } else {
      try {
        conversation = await askgConversationListStore.readTranscript(targetId, panes);
      } catch (error) {
        if (!stillWanted()) return;
        logFailure("cloud.askg.pane", "Load a conversation failed")(error);
        resetTimeline();
        setOpenFailure({
          conversationId: targetId,
          message: errorMessage(error, "Could not load this conversation."),
        });
        return;
      }
    }
    if (!stillWanted()) return;
    // A row the sidebar still shows may be gone; the refresh drops it.
    if (!conversation) {
      setOpeningRequest(null);
      askgConversationListStore.refresh();
      return;
    }
    resetTimeline();
    setAttached(null);
    session.openConversation(conversation);
    if (!kept) return;
    // What was kept may be behind (a rating, a turn from another window): it
    // is replaced only when it is, and only while nothing was done here since.
    const shown = session.getState().turns;
    askgConversationListStore.readTranscript(targetId, panes).then((fresh) => {
      if (cloudSession.signal.aborted || session.getState().turns !== shown) return;
      if (!fresh) askgConversationListStore.refresh();
      else if (!sameTranscript(fresh, kept)) session.refreshOpenConversation(fresh);
    }).catch(logFailure("cloud.askg.pane", "Reread a kept conversation failed"));
  }, [cloudSession, dispatch, dropOpenFailure, getAppState, notify, paneId, resetTimeline, session, setAttached]);

  /** A row the pointer rests on or the keyboard reached is likely the next one opened. */
  const readConversationAhead = useCallback((conversationId: string) => {
    if (!cloudSession || cloudSession.signal.aborted) return;
    const targetId = askgLiveRuns.resolveId(conversationId);
    if (targetId === session.getState().conversationId || askgLiveRuns.find(targetId) || askgLiveRuns.isPendingId(targetId)) return;
    askgConversationListStore.readAhead(targetId, askgDrawsPanes());
  }, [cloudSession, session]);

  const openConversation = useCallback((conversationId: string) => {
    setSidebarFocused(false);
    setSidebarSearchFocused(false);
    setSidebarSearchQuery("");
    setSidebarCursorId(null);
    if (focusedRef.current) focusInput();
    showConversation(conversationId).catch(logFailure("cloud.askg.pane", "Open a conversation failed"));
  }, [focusInput, showConversation]);

  const newConversation = useCallback(() => {
    if (!cloudSession || cloudSession.signal.aborted) return;
    resetTimeline();
    setAttached(null);
    askgConversationListStore.rememberOpen(null);
    session.startConversation();
    if (focusedRef.current) focusInput();
  }, [cloudSession, focusInput, resetTimeline, session, setAttached]);

  // The question a pane opens with goes in the field, ready to edit or send.
  const setComposerText = useCallback((text: string) => {
    setInputValue(text);
    const textarea = inputRef.current;
    if (!textarea) return;
    textarea.setText(text);
    moveComposerCursorToOffset(textarea, text, text.length);
  }, []);

  // A pane asked about from its header, its menu or the key: a conversation
  // of its own, added beside the ones already kept rather than in place of
  // the one on screen, with the pane attached and its question in the field.
  const startPaneConversation = useCallback((pane: AskGloomPaneAttachment) => {
    if (!cloudSession || cloudSession.signal.aborted) return;
    const currentState = getAppState();
    const hiddenScope = askHiddenBrokerScope(currentState.config, {
      brokerAccounts: currentState.brokerAccounts,
      accountId: cloudSession.accountId,
    });
    if (keepsPaneAttachmentLocal(pane, hiddenScope)) {
      notify({ body: "This pane may show broker data that cannot be shared. It was not attached.", type: "info" });
      return;
    }
    resetTimeline();
    setSidebarFocused(false);
    setSidebarSearchFocused(false);
    setSidebarCursorId(null);
    setResultFocused(false);
    askgConversationListStore.rememberOpen(null);
    session.startConversation();
    const next = attachPane(pane);
    setAttached(next);
    setComposerText(ASKG_PANE_QUESTION);
    // A pane with the user's own data asks first, so its answer owns the keyboard.
    if (next.consent === "pending") blurInput();
    else if (focusedRef.current) focusInput();
  }, [blurInput, cloudSession, focusInput, getAppState, notify, resetTimeline, session, setAttached, setComposerText]);

  const answerPaneConsent = useCallback((attach: boolean) => {
    const current = attachedRef.current;
    if (current?.consent !== "pending") return;
    setAttached({ ...current, consent: attach ? "granted" : "declined" });
    if (focusedRef.current) focusInput();
  }, [focusInput, setAttached]);

  // A question sent while the pane still asks goes without what it shows.
  const settlePaneConsent = useCallback(() => {
    const current = attachedRef.current;
    if (current?.consent === "pending") setAttached({ ...current, consent: "declined" });
  }, [setAttached]);

  // A transcript has no undo, so it is never one click from gone.
  const deleteConversation = useCallback(async (conversationId: string): Promise<boolean> => {
    if (!cloudSession || cloudSession.signal.aborted) return false;
    const confirmed = await confirmDialog(dialog, {
      title: t("Delete conversation"),
      body: [t("Delete this conversation? This cannot be undone.")],
      confirmLabel: t("Delete conversation"),
      width: 48,
    });
    if (!confirmed || cloudSession.signal.aborted) return false;
    const targetId = askgLiveRuns.resolveId(conversationId);
    const liveRun = askgLiveRuns.find(targetId);
    const isCurrent = targetId === session.getState().conversationId
      || (liveRun !== null && liveRun.controller === session.controller);
    if (isCurrent) {
      resetTimeline();
      setAttached(null);
      session.cancel();
      session.startConversation();
    }
    askgLiveRuns.cancelAndRemove(targetId);
    if (!askgLiveRuns.isPendingId(targetId)) {
      askgConversationListStore.delete(targetId).catch(logFailure("cloud.askg.pane", "Delete a conversation failed"));
    }
    return true;
  }, [cloudSession, dialog, resetTimeline, session, setAttached]);

  // Typing lands in the composer as soon as the pane has the keyboard: when it opens, when it is focused again, once the account is ready.
  const cloudPrompts = useCloudPromptsActive();
  const showGuest = cloudPrompts && !accountReady && !planAccess.signedIn && !queuedQuestion
    && questionRequest?.targetPaneId !== paneId && !(takesRequests && attachmentRequest);
  useWallView("gp-signin", showGuest);
  const keyboardReady = focused && (accountReady || showGuest);
  const wasReadyRef = useRef(false);
  useEffect(() => {
    const gained = keyboardReady && !wasReadyRef.current;
    wasReadyRef.current = keyboardReady;
    if (gained && !confirmation && attachedRef.current?.consent !== "pending") focusInput();
  }, [confirmation, focusInput, keyboardReady]);

  useEffect(() => {
    if (!focused && inputFocused) blurInput();
    if (!focused && sidebarSearchFocused) setSidebarSearchFocused(false);
  }, [blurInput, focused, inputFocused, sidebarSearchFocused]);

  useEffect(() => () => {
    dispatch({ type: "SET_INPUT_CAPTURED", captured: false, owner: inputCaptureOwnerRef.current });
  }, [dispatch]);

  // Every Ask Gloom pane hears a hand-off, and one answers it: a targeted
  // hand-off goes to that pane; an untargeted one goes to the Ask tab when on,
  // or the focused / main Ask pane. If the pane is already answering, that
  // answer keeps finishing in the background and the new question starts fresh.
  useEffect(() => {
    if (!questionRequest || !cloudSession) return;
    const targeted = questionRequest.targetPaneId !== undefined;
    const eligible = targeted
      ? questionRequest.targetPaneId === paneId
      : takesRequests && (fullView || focused || paneId === "askg:main");
    if (!eligible) return;
    if (!askgQuestionHandoff.take(questionRequest, cloudSession)) return;
    if (isTurnRunning(session.getState())) {
      resetTimeline();
      setAttached(null);
      session.startConversation();
    }
    ask(questionRequest.value);
  }, [ask, cloudSession, focused, fullView, paneId, questionRequest, resetTimeline, session, setAttached, takesRequests]);

  useEffect(() => {
    if (!takesRequests || !attachmentRequest || !cloudSession || running) return;
    if (askgAttachmentHandoff.take(attachmentRequest, cloudSession)) startPaneConversation(attachmentRequest.value);
  }, [attachmentRequest, cloudSession, running, startPaneConversation, takesRequests]);

  // Closing the pane is two Escs away, so the conversation it showed comes back with the next one this session opens.
  useEffect(() => {
    // Once per pane: a pane that comes back from a dock change has its
    // conversation already, and one that was started empty stays empty.
    if (session.restored || !cloudSession || cloudSession.signal.aborted) return;
    session.restored = true;
    const remembered = askgConversationListStore.rememberedOpen();
    if (!remembered
      || askgLiveRuns.isOpenInOtherPane(remembered, paneId)
      || (takesRequests && (questionRequest || attachmentRequest))
      || questionRequest?.targetPaneId === paneId
      || session.getState().turns.length > 0) return;
    if (session.openLiveConversation(remembered)) return;
    const panes = askgDrawsPanes();
    const kept = askgConversationListStore.keptTranscript(remembered, panes);
    void (kept ? Promise.resolve(kept) : askgConversationListStore.readTranscript(remembered, panes)).then((conversation) => {
      if (cloudSession.signal.aborted) return;
      const current = session.getState();
      // A pane asked about meanwhile has the pane to itself.
      if (!conversation || current.turns.length > 0 || current.conversationId || attachedRef.current
        || askgLiveRuns.isOpenInOtherPane(remembered, paneId)
        || (takesRequests && askgAttachmentHandoff.getSnapshot())) return;
      session.openConversation(conversation);
    }).catch((error: unknown) => {
      if (!cloudSession.signal.aborted) logFailure("cloud.askg.pane", "Restore the last open conversation failed")(error);
    });
  }, [attachedRef, attachmentRequest, cloudSession, paneId, questionRequest, session, takesRequests]);

  useEffect(() => {
    if (cloudSession && !cloudSession.signal.aborted && state.conversationId) askgConversationListStore.rememberOpen(state.conversationId);
  }, [cloudSession, state.conversationId]);

  // A rating changes a turn but not what was said, so it leaves the view on
  // the answer being rated instead of pulling it to the newest one.
  const scrolledTurnsRef = useRef(state.turns);
  useEffect(() => {
    const previous = scrolledTurnsRef.current;
    scrolledTurnsRef.current = state.turns;
    if (previous === state.turns) return;
    if (onlyFeedbackChanged(previous, state.turns)) {
      // What is kept of the conversation was read before the rating.
      const rated = controller.getState().conversationId;
      if (rated) askgConversationListStore.forgetTranscript(rated);
      return;
    }
    if (scrollRef.current) scrollBoxByPageKey(scrollRef.current, "end");
  }, [state.turns]);

  // A conversation the platform just opened belongs in the sidebar straight
  // away, titled by the question that opened it.
  useEffect(() => {
    if (!state.conversationId || !cloudSession || cloudSession.signal.aborted) return;
    const first = state.turns[0];
    askgConversationListStore.note(
      state.conversationId,
      first?.prompt?.trim() ? first.prompt : null,
    );
  }, [cloudSession, state.conversationId]);

  // The stored title and message count only settle once the turn is recorded,
  // so the list is reread when the displayed controller finishes a turn.
  const wasRunningRef = useRef<{ controller: typeof controller; running: boolean } | null>(null);
  useEffect(() => {
    if (!cloudSession || cloudSession.signal.aborted) return;
    const previous = wasRunningRef.current;
    const finished = previous?.controller === controller && previous.running && !running;
    wasRunningRef.current = { controller, running };
    if (finished) askgConversationListStore.refresh();
    // The names the answer was about are read by the first look from now on (asked.ts), unless Data Signals is off.
    if (finished && ownsWorkspace && signalFeedOn) {
      const last = controller.getState().turns.at(-1);
      const subjects = last ? turnSubjects(last) : [];
      if (subjects.length > 0) {
        const now = Date.now();
        setAskedStored((stored) => rememberAsked(storedAsked(stored, now), subjects, now));
      }
    }
    // The Ask tab says so when its answer came in while a layout was on screen.
    if (finished && fullView && !focusedRef.current) setAskFullViewAttention(true);
  }, [cloudSession, controller, fullView, ownsWorkspace, running, setAskedStored, signalFeedOn]);
  // So does an approval that waits there; looking at the tab clears the mark.
  useEffect(() => {
    if (!fullView || !cloudSession || cloudSession.signal.aborted) return;
    if (focused) {
      setAskFullViewAttention(false);
      session.noteFullViewShown?.();
    } else if (confirmation) setAskFullViewAttention(true);
  }, [cloudSession, confirmation, focused, fullView, session]);

  // A list that shrank below the point of switching leaves nothing to focus.
  useEffect(() => {
    if (!listRoom && sidebarFocused) {
      setSidebarFocused(false);
      setSidebarSearchFocused(false);
      setSidebarCursorId(null);
    }
  }, [listRoom, sidebarFocused]);

  const readDraft = useCallback(
    () => inputRef.current?.editBuffer.getText() ?? inputValue,
    [inputValue],
  );

  const signInToAsk = useCallback(() => {
    if (!readDraft().trim()) return;
    recordWallCtaClicked("gp-signin", "login");
    if (!requestAuthDialog({ mode: "login", placement: "gp-signin", reason: t("Your question stays in the draft.") })) {
      openCommandBar("Log In");
    }
  }, [openCommandBar, readDraft]);

  // The question stays in the composer while Gloom answers, and goes once it
  // is asked; the composer keeps the keyboard for the next one.
  const submitInput = useCallback(() => {
    const trimmed = readDraft().trim();
    if (!trimmed || isTurnRunning(session.getState())) return;
    setInputValue("");
    inputRef.current?.editBuffer.setText?.("");
    resetTimeline();
    settlePaneConsent();
    // Only a suggested question's number is that question.
    ask(followUpCompletionForDraft(trimmed, followUps, false)?.question ?? trimmed);
  }, [ask, followUps, readDraft, resetTimeline, session, settlePaneConsent]);

  // The terminal textarea reports edits only through `onContentChange`, and
  // the composer grows with what it holds, so the pane binds whichever
  // textarea is mounted after each render.
  const boundTextareaRef = useRef<TextareaRenderable | null>(null);
  useLayoutEffect(() => {
    const textarea = inputRef.current;
    const bound = boundTextareaRef.current;
    if (textarea === bound) return;
    if (bound) bound.onContentChange = undefined;
    boundTextareaRef.current = textarea;
    if (!textarea) return;
    textarea.onContentChange = () => setInputValue(textarea.editBuffer.getText());
  });
  useLayoutEffect(() => () => {
    const bound = boundTextareaRef.current;
    boundTextareaRef.current = null;
    if (bound) bound.onContentChange = undefined;
  }, []);

  const toggleExpanded = useCallback((toolCallId: string) => {
    setExpandedToolCallId((current) => (current === toolCallId ? null : toolCallId));
  }, []);
  useEffect(() => {
    if (!expandedToolCallId) setResultFocused(false);
  }, [expandedToolCallId]);

  const toggleGroup = useCallback((groupId: string) => {
    setOpenGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);

  const moveSelection = useCallback((direction: -1 | 1) => {
    if (timelineIds.length === 0) return;
    const index = timelineIds.indexOf(selectedId ?? "");
    // Selection starts at the newest row: that is the answer being read.
    const nextIndex = index < 0
      ? timelineIds.length - 1
      : (index + direction + timelineIds.length) % timelineIds.length;
    setSelectedId(timelineIds[nextIndex] ?? null);
  }, [selectedId, timelineIds]);

  // The selected row follows the keyboard into view in a long conversation.
  const selectedRowNodeRef = useRef<BoxRenderable | null>(null);
  const selectedRowRef = useCallback((node: BoxRenderable | null) => {
    selectedRowNodeRef.current = node;
  }, []);
  const skipReveal = useRef(true);
  useEffect(() => {
    const skip = skipReveal.current;
    skipReveal.current = false;
    if (skip || !selectedId) return;
    return afterLayout(() => revealInScrollBox(scrollRef.current, selectedRowNodeRef.current));
  }, [expandedToolCallId, feedbackFollowUpTurnId, openGroups, selectedId]);
  const scrollTimeline = useCallback((key: string) => {
    if (key === "end" || key === "home") {
      const next = key === "end" ? null : timelineIds[0] ?? null;
      if (next !== selectedId) {
        skipReveal.current = true;
        setSelectedId(next);
      }
    }
    if (scrollRef.current) scrollBoxByPageKey(scrollRef.current, key);
  }, [selectedId, setSelectedId, timelineIds]);

  // Each read as the function, ticker and options that show its data.
  const registry = getSharedRegistry() ?? null;
  const functionCount = registry?.paneTemplates.size ?? 0;
  const sourceResolver = useMemo(() => createSourceResolver(registry), [registry, functionCount]);
  // The panes an answer holds, read against the same functions.
  const readAnswerPane = useMemo(() => createAnswerPaneReader(registry), [registry, functionCount]);
  const getSessionConfig = useCallback(() => session.bindings.config, [session]);
  const noticeError = useCallback((body: string) => notify({ body, type: "error" }), [notify]);

  // A source is the pane share of the view it was read from, built here, and
  // opens the way a share link does (chat's chips), in a pane of its own.
  const openSourceTarget = useCallback(async (target: ASKGSourceTarget) => {
    if (target.kind !== "pane") return;
    const failed = (reason: string) => notify({ body: `Could not open ${formatSourceCommand(target.command)}: ${reason}`, type: "error" });
    try {
      const share = await buildASKGSourceShare(target.command, session.bindings.config);
      openSharedPane(share.data, () => failed("panes cannot open from here."));
    } catch (error) {
      failed(errorMessage(error));
    }
  }, [notify]);
  const openSource = useCallback((source: ASKGAnswerSource) => {
    void openSourceTarget(source.target);
  }, [openSourceTarget]);

  const openPaneForTool = useCallback((row: ASKGToolRow) => {
    void openSourceTarget(sourceResolver.target(row));
  }, [openSourceTarget, sourceResolver]);

  const openSymbol = useCallback((symbol: string) => {
    pinTicker(symbol, { floating: true });
  }, [pinTicker]);

  // A write waiting on the user owns the keyboard, so the answer never gets
  // typed into the composer instead; once it is answered the composer has it back.
  const hadConfirmationRef = useRef(false);
  useEffect(() => {
    const had = hadConfirmationRef.current;
    hadConfirmationRef.current = !!confirmation;
    if (confirmation && inputFocused) blurInput();
    if (had && !confirmation && focusedRef.current) focusInput();
  }, [blurInput, confirmation, focusInput, inputFocused]);

  const leaveSidebar = useCallback(() => {
    setSidebarFocused(false);
    setSidebarSearchFocused(false);
    setSidebarCursorId(null);
  }, []);

  const focusSidebarSearch = useCallback(() => {
    if (!listRoom) return;
    if (inputFocused) blurInput();
    setResultFocused(false);
    setRailOpen(true);
    setSidebarFocused(true);
    setSidebarSearchFocused(true);
    setSidebarSearchFocusToken((token) => token + 1);
  }, [blurInput, inputFocused, listRoom, setRailOpen]);

  const blurSidebarSearchToList = useCallback(() => {
    setSidebarSearchFocused(false);
    setSidebarCursorId((current) => {
      if (visibleConversations.length === 0) return null;
      const resolved = current ? askgLiveRuns.resolveId(current) : null;
      if (resolved && visibleConversations.some((row) => row.id === resolved)) return resolved;
      return visibleConversations[0]?.id ?? null;
    });
  }, [visibleConversations]);

  const clearSidebarSearch = useCallback(() => {
    setSidebarSearchQuery("");
    setSidebarSearchFocused(false);
  }, []);

  const moveSidebarCursor = useCallback((direction: -1 | 1) => {
    const rows = visibleConversations;
    if (rows.length === 0) return;
    const index = rows.findIndex((row) => row.id === sidebarCursorId);
    const nextIndex = index < 0
      ? 0
      : (index + direction + rows.length) % rows.length;
    setSidebarCursorId(rows[nextIndex]?.id ?? null);
  }, [sidebarCursorId, visibleConversations]);

  const focusSidebar = useCallback(() => {
    if (!listRoom) return;
    if (inputFocused) blurInput();
    setResultFocused(false);
    setRailOpen(true);
    setSidebarFocused(true);
    setSidebarSearchFocused(false);
    // The list opens on the conversation on screen, else on the newest visible one.
    const currentId = state.conversationId;
    const initial = currentId && visibleConversations.some((row) => row.id === currentId)
      ? currentId
      : visibleConversations[0]?.id ?? null;
    setSidebarCursorId(initial);
  }, [blurInput, inputFocused, listRoom, setRailOpen, state.conversationId, visibleConversations]);

  // What the person wrote about how they invest: read with every question, theirs to change or clear.
  const { runtime: pluginRuntime } = usePluginRenderContext();
  const profile = askProfile(config, cloudSession?.accountId);
  const editProfile = useCallback(() => {
    if (!cloudSession || cloudSession.signal.aborted) return;
    textPromptDialog(dialog, {
      title: t("About you"),
      body: [
        t("Gloom reads this with every question: the markets you follow, how you invest, your horizon, how much to explain."),
        t("It is kept on this device for your signed-in account. Clear it and nothing is sent."),
        ...(!profile && hasUnownedAskProfile(getAppState().config)
          ? [t("Older entries were not linked to an account. Enter yours again to use it here.")] : []),
      ],
      initialValue: profile,
      signal: cloudSession.signal,
      placeholder: t("Long only, Asia tech and semis, 6 to 12 months. Skip the basics."),
      multiline: true,
      rows: 5,
      allowEmpty: true,
      footer: t("Enter save · Shift+Enter newline · Esc cancel"),
      logSource: "cloud.askg.profile",
      logMessage: "Edit what Gloom knows about the person failed",
    }).then((written) => {
      if (written === undefined || cloudSession.signal.aborted) return;
      return pluginRuntime.setConfigState(ASK_PROFILE_CLOUD_PLUGIN_ID, ASK_PROFILE_SETTING,
        saveAskProfile(getAppState().config, cloudSession.accountId, written));
    }).catch(logFailure("cloud.askg.profile", "Save what Gloom knows about the person failed"));
  }, [cloudSession, dialog, getAppState, pluginRuntime, profile]);

  // What Ask sends, in full: from the tab's information buttons and the command of that name, which the tab answers.
  const explainData = useCallback(() => {
    dialog.alert({
      closeOnClickOutside: true,
      content: (context: AlertContext) => (
        <AskDataExplainedDialog {...context} signalsOn={signalFeedOn} onSignals={setSignalFeedOn} />
      ),
    }).catch(logFailure("cloud.askg.data-explained", "Open what Ask sends failed"));
  }, [dialog, setSignalFeedOn, signalFeedOn]);
  useEffect(() => (fullView ? subscribeASKGDataExplained(explainData) : undefined), [explainData, fullView]);

  // The command that edits it, run from the bar: the pane that answers hand-offs asks, once the account is known.
  const [profileEditAsked, setProfileEditAsked] = useState(false);
  useEffect(() => (takesRequests ? subscribeASKGProfileEdits(() => setProfileEditAsked(true)) : undefined), [takesRequests]);
  useEffect(() => {
    if (!profileEditAsked || !accountReady) return;
    setProfileEditAsked(false);
    editProfile();
  }, [accountReady, editProfile, profileEditAsked]);

  const toggleRail = useCallback(() => {
    leaveSidebar();
    setRailOpen((open) => !open);
  }, [leaveSidebar, setRailOpen]);

  // The row the sidebar's keyboard is on, or the open conversation when it matches the filter.
  const sidebarTargetId = sidebarCursorId
    ?? (state.conversationId && visibleConversations.some((row) => row.id === state.conversationId) ? state.conversationId : null);
  useEffect(() => {
    if (sidebarCursorId) readConversationAhead(sidebarCursorId);
  }, [readConversationAhead, sidebarCursorId]);
  const deleteSidebarConversation = useCallback(() => {
    const rows = visibleConversations;
    const index = rows.findIndex((row) => row.id === sidebarTargetId);
    if (index < 0 || !sidebarTargetId) return;
    // The cursor stays on the list: the row after, or the one before the last.
    const neighbor = rows[index + 1]?.id ?? rows[index - 1]?.id ?? null;
    deleteConversation(sidebarTargetId).then((deleted) => {
      if (deleted) setSidebarCursorId(neighbor);
    }).catch(logFailure("cloud.askg.pane", "Delete a conversation failed"));
  }, [deleteConversation, sidebarTargetId, visibleConversations]);

  const answerTexts = useMemo(
    () => state.turns.map((turn) => turn.answer).filter(Boolean),
    [state.turns],
  );
  const { catalog, openTicker } = useInlineTickers(answerTexts, { badgeQuotes: true });
  // Ticker badges in the answer open on click; `t` lists the latest answer's.
  const answerTickers = useMemo(() => {
    const latest = [...state.turns].reverse().find((turn) => turn.answer)?.answer;
    return latest
      ? collectUniqueTickerSymbols([latest]).filter((symbol) => catalog[symbol]?.status !== "missing")
      : [];
  }, [catalog, state.turns]);
  const chooseAnswerTicker = useCallback(async () => {
    if (answerTickers.length === 0) return;
    const symbol = await choiceDialog(dialog, {
      title: t("Tickers in the answer"),
      choices: answerTickers.map((entry) => ({
        id: entry,
        label: entry,
        description: catalog[entry]?.ticker?.metadata.name,
      })),
      logSource: "cloud.askg.pane",
      logMessage: "The answer tickers prompt failed",
    });
    if (symbol) openTicker(symbol);
  }, [answerTickers, catalog, dialog, openTicker]);

  const upgrade = useCallback(() => openCommandBar("UPGRADE"), [openCommandBar]);
  const unlockSignalsOnPro = useCloudUpgradeAction("ask-signals", "pro");
  const unlockSignalsOnPlus = useCloudUpgradeAction("ask-signals", "plus");

  // The answer `g` and `b` rate: the one the keyboard is on (its rating, its
  // tool rows or their fold), else the newest answer, which is the one being read.
  const selectedTurnIndex = useMemo(() => (
    selectedId
      ? state.turns.findIndex((entry) => (
        selectedId === answerStopId(entry.id)
        || selectedId === toolGroupId(entry.id)
        || entry.tools.some((row) => row.toolCallId === selectedId)
      ))
      : -1
  ), [selectedId, state.turns]);
  const feedbackTarget = useMemo<ASKGTurn | null>(() => {
    if (selectedTurnIndex >= 0) {
      const turn = state.turns[selectedTurnIndex]!;
      return canRateTurn(state, turn) ? turn : null;
    }
    return state.turns.findLast((turn) => canRateTurn(state, turn)) ?? null;
  }, [selectedTurnIndex, state]);
  // Open until the thumb changes, the answer is sent, or Esc.
  const feedbackFollowUp = useMemo<ASKGTurn | null>(() => {
    const turn = state.turns.find((entry) => entry.id === feedbackFollowUpTurnId);
    return turn && canRateTurn(state, turn) && turn.feedback?.rating === "down" && !turn.feedback.shared
      ? turn
      : null;
  }, [feedbackFollowUpTurnId, state]);

  // What each answer cites, as the commands that show it, one per pane.
  const turnSources = useMemo(
    () => answerSourcesByTurn(state.turns, sourceResolver),
    [sourceResolver, state.turns],
  );
  const sourcesTurnIndex = selectedTurnIndex >= 0 ? selectedTurnIndex : state.turns.length - 1;
  const targetTurn = state.turns[sourcesTurnIndex];
  const answer = targetTurn?.status === "complete" ? targetTurn.answer : null;
  const sources = answer !== null ? turnSources[sourcesTurnIndex] ?? NO_SOURCES : NO_SOURCES;
  const openableSources = useMemo(() => sources.filter((source) => source.target.kind === "pane"), [sources]);
  const copyAnswer = useMemo(() => {
    const index = selectedTurnIndex >= 0
      ? selectedTurnIndex
      : state.turns.findLastIndex((turn) => turn.status === "complete");
    const turn = state.turns[index];
    if (turn?.status !== "complete") return null;
    return () => {
      rendererHost.copyText(answerText(turn.answer, turnSources[index] ?? NO_SOURCES)).then(() => {
        notify({ body: t("Answer copied"), type: "success" });
      }).catch((error: unknown) => {
        notify({ body: errorMessage(error, t("Could not copy this answer.")), type: "error" });
      });
    };
  }, [notify, rendererHost, selectedTurnIndex, state.turns, turnSources]);
  const copyKeyActive = !inputFocused && !showSidebar && !confirmation;
  const chooseAnswerSource = useCallback(async () => {
    if (openableSources.length === 1) {
      openSource(openableSources[0]!);
      return;
    }
    if (openableSources.length === 0) return;
    const picked = await choiceDialog(dialog, {
      title: t("Sources of the answer"),
      choices: openableSources.map((source, index) => ({
        id: String(index),
        label: answerSourceLabel(source, displayContext),
        description: source.target.kind === "pane" ? source.target.label : undefined,
      })),
      logSource: "cloud.askg.pane",
      logMessage: "The answer sources prompt failed",
    });
    const source = picked === undefined ? undefined : openableSources[Number(picked)];
    if (source) openSource(source);
  }, [dialog, displayContext, openSource, openableSources]);

  // A source is a pane share held here; sharing the answer makes each one a
  // link (`createShare`), so it opens for whoever reads it. Made once per
  // source in this pane, by the words it opens, so copying again makes none anew.
  const sourceLinksRef = useRef(new Map<string, string>());
  const copyWithLinksRef = useRef<() => void>(() => {});
  // One copy at a time: a second press while links are being made would make them twice.
  const copyingAnswerRef = useRef(false);
  const copyAnswerWithSourceLinks = useCallback(async () => {
    if (!cloudSession || cloudSession.signal.aborted) return;
    if (answer === null || openableSources.length === 0 || copyingAnswerRef.current) return;
    if (!readyToShare(notify, () => copyWithLinksRef.current(), "share an answer's sources")) return;
    copyingAnswerRef.current = true;
    const links = sourceLinksRef.current;
    try {
      const pending: Array<{ key: string; share: ASKGSourceShare | null }> = [];
      let personal: PanePersonalData | null = null;
      for (const source of sources) {
        if (cloudSession.signal.aborted) return;
        if (source.target.kind !== "pane") continue;
        const key = formatSourceCommand(source.target.command);
        if (links.has(key) || pending.some((entry) => entry.key === key)) continue;
        const share = await buildASKGSourceShare(source.target.command, session.bindings.config).catch((error: unknown) => {
          logFailure("cloud.askg.pane", "An answer source could not be shared")(error);
          return null;
        });
        const declared = share?.data.version === 2
          ? registry?.panes.get(share.data.layout.layout.instances[0]?.paneId ?? "")?.personalData
          : undefined;
        if (typeof declared === "string") personal ??= declared;
        pending.push({ key, share });
      }
      if (personal && !await confirmDialog(dialog, {
        title: t("Copy public links?"),
        body: [personalDataNotice(personal), t("Anyone with a link can open its pane with its settings.")],
        confirmLabel: t("Copy links"),
        defaultAction: "cancel",
      })) return;
      // A source that cannot be shared leaves the rest linked; once the
      // service says the share limit is reached, the rest are not tried.
      let limited = false;
      let failure: string | null = null;
      for (const { key, share } of pending) {
        if (cloudSession.signal.aborted) return;
        if (!share || limited) continue;
        try {
          links.set(key, openLiveShareUrl((await createShare(share, undefined, cloudSession.signal)).id));
        } catch (error) {
          if (cloudSession.signal.aborted) return;
          limited = error instanceof ApiRequestError && error.status === 429;
          failure ??= errorMessage(error, t("Could not share a source."));
        }
      }
      if (cloudSession.signal.aborted) return;
      const linkOf = (source: ASKGAnswerSource) => (
        source.target.kind === "pane" ? links.get(formatSourceCommand(source.target.command)) ?? null : null
      );
      const text = answerWithSourceLinks(answer, sources, (source) => ({
        label: answerSourceLabel(source, displayContext),
        url: linkOf(source),
      }));
      await rendererHost.copyText(text);
      const unlinked = openableSources.filter((source) => linkOf(source) === null);
      if (unlinked.length === 0) {
        notify({ body: t("Answer copied, with a link to each source"), type: "success" });
      } else {
        const names = unlinked.map((source) => (
          source.ref !== null ? `[${source.ref}]` : source.target.kind === "pane" ? formatSourceCommand(source.target.command) : ""
        ));
        const reason = limited ? "the share limit is reached for now" : failure ?? "they could not be shared";
        notify({
          body: `Answer copied without a link for ${names.join(", ")}: ${reason}`,
          type: unlinked.length === openableSources.length ? "error" : "info",
        });
      }
    } catch (error) {
      notify({ body: errorMessage(error, t("Could not copy this answer.")), type: "error" });
    } finally {
      copyingAnswerRef.current = false;
    }
  }, [answer, cloudSession, dialog, displayContext, notify, openableSources, registry, rendererHost, sources]);
  copyWithLinksRef.current = () => { void copyAnswerWithSourceLinks(); };

  // A second thumbs down on the same answer opens or closes its reasons, so
  // they are always one press away and never in the way. A thumbs down hands
  // the keyboard to the answer, so its reasons answer 1 to 4 straight away.
  const rateAnswer = useCallback((turn: ASKGTurn, rating: ASKGFeedbackRating) => {
    setSelectedId(answerStopId(turn.id));
    const current = turn.feedback?.rating ?? null;
    if (rating === "down") {
      if (inputFocused) blurInput();
      setFeedbackFollowUpTurnId((open) => (current === "down" && open === turn.id ? null : turn.id));
    } else {
      setFeedbackFollowUpTurnId((open) => (open === turn.id ? null : open));
      if (inputFocused) inputRef.current?.focus?.();
    }
    if (current === rating) return;
    void controller.rateAnswer(turn.id, rating);
  }, [blurInput, controller, inputFocused]);
  const chooseFeedbackReason = useCallback((turn: ASKGTurn, reason: ASKGFeedbackReason) => {
    if (inputFocused) inputRef.current?.focus?.();
    if (turn.feedback?.reason === reason) return;
    void controller.chooseFeedbackReason(turn.id, reason);
  }, [controller, inputFocused]);
  const shareAnswer = useCallback((turn: ASKGTurn) => {
    if (inputFocused) inputRef.current?.focus?.();
    void controller.shareAnswer(turn.id);
  }, [controller, inputFocused]);

  const expandedTables = useMemo(() => toolResultTables(expandedRow?.result), [expandedRow?.result]);
  const expandedHasRows = expandedTables.some((table) => table.rows.length > 0);
  // The panel is as tall as its longest table needs (divider, heading, the
  // section bar, column header and rows), up to half the pane.
  const expandedNeed = 3 + (expandedTables.length > 1 ? 1 : 0)
    + Math.max(0, ...expandedTables.map((table) => table.rows.length));
  const attachedHeight = attachedPaneBlockHeight(attached);
  const draftLines = useMemo(() => {
    const room = fullView ? Math.min(ASK_COLUMN_CELLS, width - sidebarWidth) - 6 : width - sidebarWidth;
    const textWidth = Math.max(8, room - (nativePaneChrome ? 6 : 5));
    return Math.min(MAX_COMPOSER_LINES, Math.max(1, wrapTextLines(inputValue, textWidth).length));
  }, [fullView, inputValue, nativePaneChrome, sidebarWidth, width]);
  // The tab's field is one line until the question is longer, in type the tab sets (full-view-layout.tsx); in cells it
  // takes a line more than its text on the first look, where the type is larger.
  const firstLookField = fullView && state.turns.length === 0;
  const composerCells = nativePaneChrome ? draftLines + (firstLookField || !fullView ? 2 : 1) : draftLines;
  const composerHeight = fullView ? askFieldHeight(draftLines) : composerCells;
  const composerBlockHeight = nativePaneChrome ? composerCells : composerCells + 2;
  // Typing only a suggested follow-up's number (`1`, `2`, `3`) in an empty
  // composer offers Tab completion to fill the full question; typing anything else stays text.
  const followUpCompletion = useMemo(() => (
    inputFocused && !showSidebar && !confirmation && !feedbackFollowUp
      ? followUpCompletionForDraft(inputValue, followUps, running)
      : null
  ), [confirmation, feedbackFollowUp, followUps, inputFocused, inputValue, running, showSidebar]);
  const acceptFollowUpCompletion = useCallback(() => {
    if (!followUpCompletion) return;
    setComposerText(followUpCompletion.question);
    inputRef.current?.focus?.();
  }, [followUpCompletion, setComposerText]);

  const followUpHintHeight = followUpCompletion ? 1 : 0;
  // The conversation keeps a readable slice no matter what else is open.
  const confirmationPreview = confirmation
    ? confirmationPreviewRows(confirmation, height - composerBlockHeight - attachedHeight - followUpHintHeight - confirmationBlockHeight(0) - 6)
    : 0;
  const confirmationHeight = confirmation ? confirmationBlockHeight(confirmationPreview) : 0;
  const detailBudget = height - composerBlockHeight - confirmationHeight - attachedHeight - followUpHintHeight - 6;
  const detailHeight = expandedRow && expandedHasRows && detailBudget >= MIN_DETAIL_HEIGHT
    ? Math.min(Math.floor(height / 2), detailBudget, Math.max(MIN_DETAIL_HEIGHT, expandedNeed))
    : 0;
  const resultActive = resultFocused && !!expandedRow && detailHeight > 0 && !inputFocused && !showSidebar;
  // `o` opens the pane of the result the rows belong to, else the selected row's.
  const paneRow = resultActive ? expandedRow : selectedRow;
  const canOpenPane = !!paneRow && sourceResolver.target(paneRow).kind === "pane";
  const expandTarget = resultActive ? expandedRow : selectedRow;

  const toggleResult = useCallback((row: ASKGToolRow) => {
    const expanding = expandedToolCallId !== row.toolCallId;
    toggleExpanded(row.toolCallId);
    setResultFocused(expanding && toolResultTables(row.result).some((table) => table.rows.length > 0));
  }, [expandedToolCallId, toggleExpanded]);

  // A click opens or closes a row without taking the keyboard from the
  // composer: the next thing typed is still the follow-up.
  const pressRow = useCallback((toolCallId: string) => {
    setSelectedId(toolCallId);
    toggleExpanded(toolCallId);
    if (inputFocused) inputRef.current?.focus?.();
  }, [inputFocused, toggleExpanded]);
  const pressGroup = useCallback((groupId: string) => {
    setSelectedId(groupId);
    toggleGroup(groupId);
    if (inputFocused) inputRef.current?.focus?.();
  }, [inputFocused, toggleGroup]);

  const unlockSignal = (plan: "plus" | "pro") => {
    (plan === "plus" ? unlockSignalsOnPlus : unlockSignalsOnPro)()
      .catch(logFailure("cloud.askg.first-look", "Opening the plan a locked signal needs failed"));
  };
  const openListing = useInlineTickerOpener();
  const browseSignals = fullView && firstLook && !attached && !openingId && !openFailure;
  const signalIndex = browseSignals && focused && !showSidebar && !inputFocused && !confirmation
    ? firstLookOffer.signals.findIndex((signal) => signal.id === signalId) : -1;
  const activeSignal = firstLookOffer.signals[signalIndex];
  const startSignals = () => {
    const lead = firstLookOffer.signals[0];
    if (!lead) return;
    leaveSidebar();
    blurInput();
    setExampleIndex(null);
    setSignalId(lead.id);
  };

  // Leaves the composer for the timeline, on the newest row (or the last example).
  const enterTimeline = useCallback(() => {
    blurInput();
    if (state.turns.length === 0) {
      if (examples.length > 0) setExampleIndex(examples.length - 1);
      return;
    }
    if (!selectedId && timelineIds.length > 0) setSelectedId(timelineIds[timelineIds.length - 1] ?? null);
  }, [blurInput, examples.length, selectedId, state.turns.length, timelineIds]);

  // Intercept Tab before the textarea or global focus switch consumes it when a follow-up completion is active.
  useShortcut((event) => {
    if (!focused || !accountReady || !followUpCompletion) return;
    if (!isPlainKey(event, "tab")) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    acceptFollowUpCompletion();
  }, { allowEditable: true, phase: "before" });

  useShortcut((event) => {
    if (!focused) return;
    const run = (action?: () => void) => {
      event.preventDefault();
      event.stopPropagation();
      action?.();
    };
    if (showGuest) {
      if (inputFocused && isPlainKey(event, "escape")) return run(blurInput);
      if (!inputFocused && isPlainKey(event, "enter", "return")) return run(focusInput);
      return;
    }
    if (!accountReady) return;
    if (nativePaneChrome && matchesKeyChord(ASK_NEW_CONVERSATION, event)) {
      // The same action as the button, including keeping a draft. Never
      // dismiss a pending approval or consent request with a shortcut.
      return run(confirmation || paneConsentPending || event.repeat ? undefined : newConversation);
    }
    const pageKey = isPlainKey(event, "home", "end", "pageup", "pagedown");
    if (confirmation) {
      if (pageKey) return run();
      if (isPlainKey(event, "y")) return run(() => session.controller.resolveConfirmation(confirmation.toolCallId, true));
      if (isPlainKey(event, "n", "escape")) return run(() => session.controller.resolveConfirmation(confirmation.toolCallId, false));
    }
    // A pane's contents wait on a yes or a no, unless the field was clicked
    // into instead: then what is typed is the question.
    if (paneConsentPending && !inputFocused) {
      if (isPlainKey(event, ATTACH_PANE_KEY)) return run(() => answerPaneConsent(true));
      if (isPlainKey(event, LEAVE_OUT_PANE_KEY, "escape")) return run(() => answerPaneConsent(false));
    }
    // The sidebar owns the keyboard while it has focus, so the same arrows
    // that walk the tool timeline walk the conversation list instead.
    if (showSidebar) {
      // While typing in the search field, InputSearchBar handles characters, Down, Enter and Esc.
      if (sidebarSearchFocused) return;
      if (isPlainKey(event, "/")) return run(focusSidebarSearch);
      if (isPlainKey(event, "escape")) {
        return run(() => {
          if (trimmedSearch) {
            setSidebarSearchQuery("");
            return;
          }
          leaveSidebar();
          focusInput();
        });
      }
      if (isPlainKey(event, "right")) return run(() => { leaveSidebar(); focusInput(); });
      if (isPlainKey(event, "enter", "return")) {
        return run(() => {
          const target = sidebarTargetId;
          leaveSidebar();
          if (target) openConversation(target);
          else focusInput();
        });
      }
      if (isPlainKey(event, "j", "down")) return run(() => moveSidebarCursor(1));
      if (isPlainKey(event, "k", "up")) {
        return run(() => {
          const index = visibleConversations.findIndex((row) => row.id === sidebarCursorId);
          if (event.name === "up" && (visibleConversations.length === 0 || index <= 0)) {
            focusSidebarSearch();
            return;
          }
          moveSidebarCursor(-1);
        });
      }
      if (isPlainKey(event, "n")) return run(() => { leaveSidebar(); newConversation(); });
      if (isPlainKey(event, "d", "delete")) return run(deleteSidebarConversation);
      // `<` and `>` fall through to the sidebar kit, which resizes it.
      return;
    }
    if (activeSignal) {
      if (isPlainKey(event, "escape")) return run(focusInput);
      if (isPlainKey(event, "enter", "return", "t")) return run(() => openListing(activeSignal.symbol, activeSignal.exchange));
      const next = isPlainKey(event, "down", "right", "j") ? 1 : isPlainKey(event, "up", "left", "k") ? -1 : 0;
      if (next) return run(() => {
        const adjacent = firstLookOffer.signals[signalIndex + next];
        if (adjacent) setSignalId(adjacent.id);
        else focusInput();
      });
      // Research actions use the panel's own freshness and plan checks.
      if (!activeSignal.card?.research) {
        const { locked, question } = activeSignal;
        if (locked && isPlainKey(event, "o")) return run(() => unlockSignal(locked));
        if (!locked && quota !== 0 && isPlainKey(event, "a")) return run(() => askAndCompose(question));
      }
      return;
    }
    if (browseSignals && firstLookOffer.signals.length && exampleIndex === null && isPlainKey(event, "down")
        && (!inputFocused || !readDraft().trim())) return run(startSignals);
    if (inputFocused) {
      const empty = !readDraft().trim();
      if (isPlainKey(event, "escape")) {
        // Leaving an empty composer counts toward a double-Esc close; a draft does not.
        return run(() => { if (empty) countEscapeTowardClose(event); blurInput(); });
      }
      if (empty && isPlainKey(event, "up")) return run(enterTimeline);
      if (empty && isPlainKey(event, "left") && listRoom) return run(focusSidebar);
      return;
    }
    if (resultActive) {
      if (isPlainKey(event, "escape")) return run(() => setResultFocused(false));
      // The result table walks and opens its own rows.
      if (pageKey || isPlainKey(event, "j", "k", "up", "down", "enter", "return")) return;
    }
    if (state.turns.length > 0 && pageKey) {
      return run(() => scrollTimeline(event.name!));
    }
    if (feedbackFollowUp) {
      if (isPlainKey(event, "escape")) return run(() => setFeedbackFollowUpTurnId(null));
      const reason = FEEDBACK_REASONS.find((entry) => isPlainKey(event, entry.key));
      if (reason) return run(() => chooseFeedbackReason(feedbackFollowUp, reason.reason));
      if (isPlainKey(event, SHARE_ANSWER_KEY)) return run(() => shareAnswer(feedbackFollowUp));
    }
    // Each suggested question asks on its key, unless a thumbs down's reasons have them.
    const followUp = followUps.find((_question, index) => isPlainKey(event, followUpKey(index)));
    if (followUp && !feedbackFollowUp && !running) return run(() => askAndCompose(followUp));
    if (isPlainKey(event, GOOD_ANSWER_KEY, BAD_ANSWER_KEY) && feedbackTarget) {
      return run(() => rateAnswer(feedbackTarget, event.name === GOOD_ANSWER_KEY ? "up" : "down"));
    }
    if (state.turns.length === 0 && examples.length > 0) {
      if (isPlainKey(event, "j", "down")) {
        return run(() => {
          setExampleIndex((index) => (index === null || index >= examples.length - 1 ? null : index + 1));
          if (exampleIndex === examples.length - 1) focusInput();
        });
      }
      if (isPlainKey(event, "k", "up")) {
        return run(() => setExampleIndex((index) => (index === null ? examples.length - 1 : Math.max(0, index - 1))));
      }
      if (isPlainKey(event, "enter", "return") && exampleIndex !== null) {
        return run(() => {
          const question = examples[exampleIndex];
          setExampleIndex(null);
          if (question) askAndCompose(question);
        });
      }
    }
    if (isPlainKey(event, "escape") && (selectedId || exampleIndex !== null)) {
      return run(() => { setSelectedId(null); setExampleIndex(null); });
    }
    if (isPlainKey(event, "left") && listRoom) return run(focusSidebar);
    if (isPlainKey(event, "enter", "return")) return run(focusInput);
    // With tool rows the arrows walk them; without, they scroll the answer.
    if (isPlainKey(event, "j", "down") && timelineIds.length > 0) return run(() => moveSelection(1));
    if (isPlainKey(event, "k", "up") && timelineIds.length > 0) return run(() => moveSelection(-1));
    if (isPlainKey(event, "x") && selectedGroupTurn && !resultActive) return run(() => toggleGroup(toolGroupId(selectedGroupTurn.id)));
    if (isPlainKey(event, "x") && expandTarget) return run(() => toggleResult(expandTarget));
    if (isPlainKey(event, "o") && paneRow && canOpenPane) return run(() => openPaneForTool(paneRow));
    // Off a call, `o` opens what the answer cites.
    if (isPlainKey(event, "o") && !paneRow && openableSources.length > 0) return run(() => { void chooseAnswerSource(); });
    if (isPlainKey(event, UNDO_KEY) && selectedRow && canUndo(selectedRow)) return run(() => { void controller.undo(selectedRow.toolCallId); });
    if (isPlainKey(event, "t") && answerTickers.length > 0) return run(() => { void chooseAnswerTicker(); });
    if (isPlainKey(event, "n") && state.turns.length > 0 && !confirmation) return run(newConversation);
    if (event.name === UPGRADE_KEY && !event.ctrl && !event.meta && !event.alt && needsUpgrade) return run(upgrade);
    if (isPlainKey(event, "r") && retryableTurn) return run(() => retryAndCompose(retryableTurn.id));
    if (isPlainKey(event, "c") && running) run(() => session.cancel());
  }, { allowEditable: true });

  // Hints follow the keyboard: the composer keeps only the conversation's own
  // actions (each one also a click), the sidebar its list keys, and the
  // timeline everything else.
  const hints = useMemo<PaneHint[]>(() => {
    const list: PaneHint[] = [];
    if (!accountReady) return list;
    if (confirmation) {
      list.push(
        { id: "approve", key: "y", label: "es approve", title: "Approve", remoteScope: ASKG_PROMPT_SCOPE, onPress: () => controller.resolveConfirmation(confirmation.toolCallId, true) },
        { id: "decline", key: "n", label: "o decline", title: "Decline", remoteScope: ASKG_PROMPT_SCOPE, onPress: () => controller.resolveConfirmation(confirmation.toolCallId, false) },
      );
    } else if (paneConsentPending) {
      list.push(
        { id: "attach-pane", key: ATTACH_PANE_KEY, label: " attach", title: "Attach the Pane's Contents", remoteScope: ASKG_PROMPT_SCOPE, onPress: () => answerPaneConsent(true) },
        { id: "leave-out-pane", key: LEAVE_OUT_PANE_KEY, label: " leave out", title: "Leave Out the Pane's Contents", remoteScope: ASKG_PROMPT_SCOPE, onPress: () => answerPaneConsent(false) },
      );
    }
    if (showSidebar) {
      if (sidebarSearchFocused) {
        list.push(
          { id: "search-results", key: "↓", label: " results", title: "Jump to Results", onPress: blurSidebarSearchToList },
          { id: "search-clear", key: "Esc", label: " clear", title: "Clear Search", onPress: clearSidebarSearch },
        );
        return list;
      }
      list.push({ id: "search", key: "/", label: " search", title: "Search Conversations", onPress: focusSidebarSearch });
      // While a write waits, n answers it.
      if (!confirmation) list.push({ id: "new", key: "n", label: "ew conversation", onPress: () => { leaveSidebar(); newConversation(); } });
      if (sidebarTargetId) list.push({ id: "delete", key: "d", label: "elete", onPress: deleteSidebarConversation });
      return list;
    }
    if (followUpCompletion) {
      list.push({
        id: "complete-follow-up",
        key: "Tab",
        label: " edit",
        title: tf("Fill: {question}", { question: followUpCompletion.question }),
        onPress: acceptFollowUpCompletion,
      });
    }
    if (running) list.push({ id: "cancel", key: "c", label: "ancel", title: "Stop Answer", onPress: () => session.cancel() });
    if (retryableTurn) list.push({ id: "retry", key: "r", label: retryableTurn.status === "cancelled" ? " ask again" : "etry", title: "Ask Again", onPress: () => retryAndCompose(retryableTurn.id) });
    if (needsUpgrade) list.push({ id: "upgrade", key: UPGRADE_KEY, label: "upgrade", title: "Upgrade to Pro", onPress: upgrade });
    if (!inputFocused) {
      if (!confirmation && !resultActive && state.turns.length > 0) {
        list.push({ id: "latest", key: "End", label: " latest", title: "Jump to Latest Answer", onPress: () => scrollTimeline("end") });
      }
      if (resultActive) list.push({ id: "result-back", key: "Esc", label: "timeline", title: "Back to Timeline", onPress: () => setResultFocused(false) });
      if (selectedGroupTurn && !resultActive) {
        const open = openGroups.has(toolGroupId(selectedGroupTurn.id));
        list.push({
          id: "expand",
          key: "x",
          label: open ? " fold calls" : " show calls",
          title: open ? "Fold Calls" : "Show Calls",
          onPress: () => toggleGroup(toolGroupId(selectedGroupTurn.id)),
        });
      } else if (expandTarget) {
        const expanded = expandTarget.toolCallId === expandedToolCallId;
        list.push({
          id: "expand",
          key: "x",
          label: expanded ? " collapse" : "pand",
          title: expanded ? "Collapse Row" : "Expand Row",
          onPress: () => toggleResult(expandTarget),
        });
      }
      if (paneRow && canOpenPane) list.push({ id: "open-pane", key: "o", label: "pen pane", onPress: () => openPaneForTool(paneRow) });
      else if (!paneRow && openableSources.length > 0) {
        const one = openableSources.length === 1;
        list.push({
          id: "open-source",
          key: "o",
          label: one ? "pen source" : "pen sources",
          title: one ? "Open Source" : "Open a Source",
          onPress: () => void chooseAnswerSource(),
        });
      }
      if (selectedRow && canUndo(selectedRow)) {
        list.push({ id: "undo", key: UNDO_KEY, label: " undo", title: "Undo", onPress: () => void controller.undo(selectedRow.toolCallId) });
      }
      // An open thumbs down takes the keys for its reasons and the send; the
      // thumbs keep working, they just leave the footer room for these.
      if (feedbackFollowUp) {
        for (const entry of FEEDBACK_REASONS) {
          list.push({
            id: `feedback-${entry.reason}`,
            key: entry.key,
            label: entry.hint,
            title: entry.title,
            onPress: () => chooseFeedbackReason(feedbackFollowUp, entry.reason),
          });
        }
        list.push({ id: "feedback-share", key: SHARE_ANSWER_KEY, label: "end", title: "Send This Answer to Gloom", onPress: () => shareAnswer(feedbackFollowUp) });
      } else if (feedbackTarget) {
        list.push(
          { id: "feedback-good", key: GOOD_ANSWER_KEY, label: "ood", title: "Good Answer", onPress: () => rateAnswer(feedbackTarget, "up") },
          { id: "feedback-bad", key: BAD_ANSWER_KEY, label: "ad", title: "Bad Answer", onPress: () => rateAnswer(feedbackTarget, "down") },
        );
      }
      // `[1] [2] [3] ask next`: the keys read as one action, each its own question.
      if (!feedbackFollowUp && !running) {
        followUps.forEach((question, index) => {
          list.push({
            id: `follow-up-${index}`,
            key: followUpKey(index),
            label: index === followUps.length - 1 ? " ask next" : "",
            title: `Ask: ${question}`,
            onPress: () => askAndCompose(question),
          });
        });
      }
      if (answerTickers.length > 0) list.push({ id: "tickers", key: "t", label: "ickers", onPress: () => void chooseAnswerTicker() });
    }
    if (state.turns.length > 0 && !confirmation) list.push({ id: "new", key: "n", label: "ew", title: "New Conversation", onPress: newConversation });
    if (listRoom) list.push({ id: "conversations", key: "←", label: " conversations", title: "Conversations", onPress: focusSidebar });
    if (copyKeyActive && copyAnswer) list.push({ id: "copy-answer", key: "C", label: "opy answer", title: "Copy Answer", onPress: copyAnswer });
    return list;
  }, [
    acceptFollowUpCompletion,
    accountReady,
    answerPaneConsent,
    askAndCompose,
    answerTickers.length,
    blurSidebarSearchToList,
    canOpenPane,
    chooseAnswerSource,
    chooseAnswerTicker,
    chooseFeedbackReason,
    clearSidebarSearch,
    confirmation,
    controller,
    copyAnswer,
    copyKeyActive,
    deleteSidebarConversation,
    expandTarget,
    expandedToolCallId,
    feedbackFollowUp,
    feedbackTarget,
    focusSidebar,
    focusSidebarSearch,
    followUpCompletion,
    followUps,
    inputFocused,
    leaveSidebar,
    listRoom,
    needsUpgrade,
    newConversation,
    openGroups,
    openPaneForTool,
    openableSources.length,
    paneConsentPending,
    paneRow,
    rateAnswer,
    resultActive,
    retryAndCompose,
    retryableTurn,
    running,
    scrollTimeline,
    selectedGroupTurn,
    selectedRow,
    session,
    shareAnswer,
    showSidebar,
    sidebarSearchFocused,
    sidebarTargetId,
    state.turns.length,
    toggleGroup,
    toggleResult,
    upgrade,
  ]);

  const quota = state.limits && state.limits.turnsRemainingToday >= 0
    ? state.limits.turnsRemainingToday
    : null;
  usePaneFooter(`askg:${paneId}`, () => ({
    info: [
      ...(running
        ? [{ id: "streaming", parts: [{ text: t("Answering"), tone: "muted" as const }] }]
        : []),
      ...(confirmation
        ? [{ id: "confirm", parts: [{ text: t("Waiting for approval"), tone: "warning" as const }] }]
        : []),
      // The answer that hit the cap already says so.
      ...(quota !== null && quota <= LOW_QUOTA && activeTurn(state)?.error?.code !== "daily_turn_cap"
        ? [{
          id: "quota",
          parts: [{
            text: remainingQuestions(quota),
            tone: quota === 0 ? "warning" as const : "muted" as const,
          }],
        }]
        : []),
    ],
    hints,
    menu: !accountReady
      ? []
      : [
        ...(state.turns.length === 0
          ? examples.map((question, index): ContextMenuItem => ({
            id: `example-${index}`,
            label: tf("Ask: {question}", { question }),
            onSelect: () => askAndCompose(question),
          }))
          // The terminal cannot press a citation inside a line: the menu opens each.
          : [
            ...(copyAnswer && !copyKeyActive
              ? [{ id: "copy-answer", label: "Copy Answer", onSelect: copyAnswer }]
              : []),
            ...(openableSources.length > 0
              ? [{ id: "copy-answer-sources", label: "Copy Answer with Source Links", onSelect: () => copyWithLinksRef.current() }]
              : []),
            ...openableSources.map((source, index): ContextMenuItem => ({
              id: `source-${index}`,
              label: tf("Open {label}", { label: answerSourceLabel(source, displayContext) }),
              onSelect: () => openSource(source),
            })),
          ]),
        { id: "about-you", label: profile ? "Edit What Gloom Knows About You" : "Tell Gloom About You", onSelect: editProfile },
        // The tab's first look asks Gloom which of the person's tickers have a signal in its data; this is its switch.
        ...(fullView
          ? [{
            id: "data-signals",
            label: signalFeedOn ? "Turn Off Data Signals" : "Turn On Data Signals",
            onSelect: () => setSignalFeedOn(!signalFeedOn),
          }, { id: "data-explained", label: "What Ask Sends…", onSelect: explainData }]
          : []),
      ],
  }), [accountReady, askAndCompose, confirmation, copyAnswer, copyKeyActive, displayContext, editProfile, examples, explainData, fullView, hints, openSource, openableSources, profile, quota, running, setSignalFeedOn, signalFeedOn, state]);

  if (!accountReady && !showGuest) {
    return (
      <SignInWall
        placement="gp-signin"
        action="ask questions about anything on screen"
        needsVerification={planAccess.signedIn}
        hint={askgWallHint(wallFunctions, commandBarKey, queuedQuestion)}
      />
    );
  }

  const bodyWidth = listCoversBody ? width : Math.max(24, width - sidebarWidth);
  // The Ask tab's column, and a pane's body less its inset.
  const contentWidth = fullView
    ? Math.max(24, Math.min(ASK_COLUMN_CELLS, bodyWidth - 4))
    : Math.max(24, bodyWidth - (nativePaneChrome ? 2 : 4));
  const promptWidth = fullView ? contentWidth : bodyWidth;
  const lastTurnId = activeTurn(state)?.id ?? null;
  const placeholder = running
    ? t("Gloom is answering…")
    : state.turns.length > 0
      ? t("Ask a follow-up…")
      : fullView
        ? (promptWidth < 68 ? t("Ask about a ticker…") : t("Ask about a holding, a ticker, a sector or the market…"))
        : t("Ask Gloom a question…");

  const sendControl = showGuest && inputValue.trim()
    ? <Button label={t("Sign in to ask")} variant="primary" stopPropagation onPress={signInToAsk} />
    : <AskSendControl running={running} ready={inputValue.trim().length > 0} onSend={submitInput} onStop={() => session.cancel()} />;
  const composer = (
    <MessageComposer
      inputRef={inputRef}
      initialValue={inputValue}
      focused={inputFocused && focused}
      placeholder={placeholder}
      width="100%"
      height={showGuest ? composerCells : composerHeight}
      terminalPrefix=" > "
      terminalBottomInset={nativePaneChrome ? 0 : 1}
      onFocusRequest={focusInput}
      onInput={setInputValue}
      keyBindings={[
        { name: "return", action: "submit" },
        { name: "linefeed", action: "submit" },
        { name: "return", shift: true, action: "newline" },
        { name: "linefeed", shift: true, action: "newline" },
      ]}
      onSubmit={showGuest ? signInToAsk : submitInput}
      wrapText
      // The Ask tab draws the field's surface. Its one control, which sends or stops, ends the field.
      bare={fullView && !showGuest}
      accessory={fullView || showGuest ? sendControl : undefined}
    />
  );

  if (showGuest) {
    return (
      <Box flexDirection="column" flexGrow={1} minHeight={0}>
        <GuestExamples width={width} context={displayContext} onOpen={openSource} />
        {composer}
        {!nativePaneChrome && !!inputValue.trim() && (
          <Button label={t("Sign in to ask")} variant="primary" stopPropagation onPress={signInToAsk} />
        )}
      </Box>
    );
  }

  const turns = state.turns.map((turn, index) => (
    <TurnView
      key={turn.id}
      turn={turn}
      width={contentWidth}
      latest={turn.id === lastTurnId}
      rateable={canRateTurn(state, turn)}
      feedbackSelected={selectedId === answerStopId(turn.id)}
      feedbackKeysShown={focused && !inputFocused && !showSidebar && feedbackTarget?.id === turn.id}
      feedbackFollowUpOpen={feedbackFollowUp?.id === turn.id}
      selectedRowRef={selectedRowRef}
      catalog={catalog}
      openTicker={openTicker}
      tools={(
        <TurnTools
          turn={turn}
          width={contentWidth}
          context={displayContext}
          selectedId={selectedId}
          expandedToolCallId={expandedToolCallId}
          openGroups={openGroups}
          selectedRowRef={selectedRowRef}
          onPressRow={pressRow}
          onPressGroup={pressGroup}
          onUndo={(toolCallId) => void controller.undo(toolCallId)}
        />
      )}
      research={signalFeedOn && thread && dismissedResearch !== thread && turn.id === lastTurnId && turn.status === "complete" && !turn.error
        ? <AnswerSignal prompt={turn.prompt} sources={turnSources[index] ?? NO_SOURCES} width={contentWidth} onDismiss={() => dismissResearch(thread)} /> : null}
      sources={turnSources[index] ?? NO_SOURCES}
      followUps={turn.id === lastTurnId ? followUps : NO_FOLLOW_UPS}
      displayContext={displayContext}
      onOpenSource={openSource}
      onAskFollowUp={(question) => {
        leaveSidebar();
        askAndCompose(question);
      }}
      onRetry={() => retryAndCompose(turn.id)}
      onUpgrade={upgrade}
      // The controls keep their press from the column behind them, so
      // they close the list themselves.
      onRate={(rating) => {
        leaveSidebar();
        rateAnswer(turn, rating);
      }}
      onReason={(reason) => {
        leaveSidebar();
        chooseFeedbackReason(turn, reason);
      }}
      onShare={() => {
        leaveSidebar();
        shareAnswer(turn);
      }}
      readPane={readAnswerPane}
      getConfig={getSessionConfig}
      onNotice={noticeError}
    />
  ));

  // What stands in for a conversation that is not here: the wait, once it is
  // long enough to see, or the failure of one that could not be loaded.
  const openStateBody = openingId && openingWaits ? (
    <PaneStatusBody subject={t("Conversation")} loading loadingLabel={t("Loading conversation...")} />
  ) : openFailure ? (
    <PaneStatusBody
      subject={t("Conversation")}
      error={openFailure.message}
      retry={{ onRetry: () => showConversation(openFailure.conversationId) }}
    />
  ) : null;

  // What waits on an answer, over the field.
  const prompts = (
    <>
      {confirmation ? (
        <ConfirmationPrompt
          row={confirmation}
          previewRows={confirmationPreview}
          width={contentWidth}
          onApprove={() => controller.resolveConfirmation(confirmation.toolCallId, true)}
          onDecline={() => controller.resolveConfirmation(confirmation.toolCallId, false)}
        />
      ) : null}

      {expandedRow && detailHeight > 0 ? (
        <Box flexDirection="column" flexShrink={0}>
          <Divider />
          <ToolResultDetail
            row={expandedRow}
            view={describeToolRow(expandedRow, displayContext)}
            width={nativePaneChrome ? promptWidth : promptWidth - 2}
            height={detailHeight - 1}
            focused={focused && resultActive}
            canOpenPane={sourceResolver.target(expandedRow).kind === "pane"}
            openPaneShortcut={paneRow?.toolCallId === expandedRow.toolCallId && canOpenPane ? "o" : undefined}
            onOpenSymbol={openSymbol}
            onOpenPane={() => openPaneForTool(expandedRow)}
          />
        </Box>
      ) : null}

      {attached ? (
        <AttachedPaneBlock
          attached={attached}
          width={promptWidth}
          onAttach={() => answerPaneConsent(true)}
          onLeaveOut={() => answerPaneConsent(false)}
          onRemove={() => {
            setAttached(null);
            if (focusedRef.current) focusInput();
          }}
        />
      ) : null}

      {/* The tab says it in the line under the field. */}
      {followUpCompletion && !fullView ? (
        <FollowUpCompletionHint
          question={followUpCompletion.question}
          width={promptWidth}
          onAsk={submitInput}
        />
      ) : null}
    </>
  );

  const activeRunId = liveRuns.find((run) => run.controller === controller)?.id ?? null;
  const currentConversationId = state.conversationId ?? activeRunId;

  if (fullView) {
    // A row is the open one from the press, before its transcript is here. The
    // title over the column changes with what the column shows.
    const shownId = openingId ?? currentConversationId;
    const waitingId = openingId && openingWaits ? openingId : null;
    const titledId = waitingId ?? currentConversationId;
    const openSummary = allConversations.find((conversation) => conversation.id === titledId);
    const lowQuota = quota !== null && quota <= LOW_QUOTA;
    const railNote = conversations.error
      ? "List unavailable"
      : sidebarSearching && visibleConversations.length === 0
        ? "Searching…"
        : trimmedSearch && visibleConversations.length === 0
          ? "No matches"
          : allConversations.length > 0
            ? null
            : conversations.loaded ? "No conversations yet" : "Loading";
    return (
      <AskFullViewFrame
        rail={(
          <AskRail
            width={sidebarWidth}
            viewWidth={width}
            conversations={visibleConversations}
            openId={shownId}
            cursorId={showSidebar && !sidebarSearchFocused ? sidebarCursorId : null}
            note={railNote}
            profile={profile}
            focused={focused}
            searchQuery={sidebarSearchQuery}
            searchFocused={sidebarSearchFocused}
            searchFocusToken={sidebarSearchFocusToken}
            onSearchChange={setSidebarSearchQuery}
            onSearchFocus={focusSidebarSearch}
            onSearchBlur={() => setSidebarSearchFocused(false)}
            onSearchNavigateDown={blurSidebarSearchToList}
            onEditProfile={editProfile}
            onNew={() => {
              leaveSidebar();
              newConversation();
            }}
            onOpen={openConversation}
            onRest={readConversationAhead}
            onDelete={(conversationId) => {
              deleteConversation(conversationId).catch(logFailure("cloud.askg.pane", "Delete a conversation failed"));
            }}
            onPress={() => {
              if (inputFocused) blurInput();
            }}
            // The pointer took the keyboard to drag the edge: a question being written gets it back.
            onResized={() => {
              if (inputFocused) focusInput();
            }}
          />
        )}
        railShown={railShown}
        railFits={railFits}
        conversationTitle={openSummary && (waitingId || !askTitleRepeatsQuestion(openSummary.title, state.turns[0]?.prompt)) ? askgConversationLabel(openSummary) : null}
        onToggleRail={toggleRail}
        onNew={newConversation}
        onExplain={explainData}
        empty={state.turns.length === 0 && !openStateBody}
        title="Ask Gloom."
        firstLook={attached ? null : (
          <>
            {/* The file a broker's export is picked from, for the card about positions. */}
            {positionsImport.picker}
            <AskFirstLook
              names={firstLookOffer.names}
              compactNames={!railFits}
              onBrowse={browseSignals && !inputValue.trim() ? startSignals : undefined}
              signals={firstLookOffer.signals}
              exhausted={quota === 0}
              starters={firstLookOffer.starters}
              activeStarter={inputFocused ? null : exampleIndex}
              onAsk={askAndCompose}
              onOpen={openListing}
              activeSignal={activeSignal?.id ?? null}
              onUnlock={unlockSignal}
              positions={positionsOffer}
              onExplain={explainData}
            />
          </>
        )}
        conversation={(
          <ScrollBox ref={scrollRef} flexGrow={1} minHeight={0} scrollY stickyScroll stickyStart="bottom" focusable={false} paddingX={2}>
            <Box flexDirection="column" style={ASK_CONVERSATION_COLUMN_STYLE}>
              {openStateBody ?? turns}
            </Box>
          </ScrollBox>
        )}
        prompts={prompts}
        field={composer}
        fieldFocused={inputFocused && focused}
        caption={activeSignal
          ? [railFits ? t("↑↓ Browse") : "↑↓", t("Enter Ticker"), activeSignal.card?.research && t("E Evidence"),
            quota !== 0 && !activeSignal.locked && t("A Ask"), railFits ? t("Esc Back") : "Esc"].filter(Boolean).join(railFits ? "   " : " ")
          : followUpCompletion
            ? tf("Enter asks: {question}   Tab edits it first", { question: followUpCompletion.question })
            : lowQuota
              ? remainingQuestions(quota)
              : null}
        captionTone={lowQuota && quota === 0 && !activeSignal && !followUpCompletion ? "warning" : "muted"}
        onPressColumn={leaveSidebar}
      />
    );
  }

  return (
    <Box
      flexDirection="row"
      width={nativePaneChrome ? "100%" : width}
      height={nativePaneChrome ? "100%" : height}
      overflow="hidden"
    >
      {showSidebar ? (
        <ASKGConversationSidebar
          conversations={visibleConversations}
          activeConversationId={sidebarSearchFocused ? null : (sidebarCursorId ?? openingId ?? currentConversationId)}
          searchQuery={sidebarSearchQuery}
          searchFocused={sidebarSearchFocused}
          searchFocusToken={sidebarSearchFocusToken}
          searching={sidebarSearching}
          width={sidebarWidth}
          paneWidth={width}
          height={height}
          focused={focused}
          keyboardFocused={focused && !sidebarSearchFocused}
          onSearchChange={setSidebarSearchQuery}
          onSearchFocus={() => {
            if (inputFocused) blurInput();
            setResultFocused(false);
            setSidebarFocused(true);
            setSidebarSearchFocused(true);
          }}
          onSearchBlur={() => setSidebarSearchFocused(false)}
          onSearchNavigateDown={blurSidebarSearchToList}
          onSelect={openConversation}
          onFocusRequest={() => {
            if (inputFocused) blurInput();
            setResultFocused(false);
            setSidebarFocused(true);
          }}
          onNewConversation={() => {
            leaveSidebar();
            newConversation();
          }}
          onDelete={(conversationId) => {
            deleteConversation(conversationId).catch(logFailure("cloud.askg.pane", "Delete a conversation failed"));
          }}
        />
      ) : null}

      <Box
        visible={!listCoversBody}
        flexDirection="column"
        width={nativePaneChrome ? undefined : bodyWidth}
        height={nativePaneChrome ? "100%" : height}
        flexGrow={nativePaneChrome ? 1 : undefined}
        // Without shrink the column takes the width of its longest line, so a
        // tool note ran past the pane's edge on desktop instead of wrapping.
        flexShrink={nativePaneChrome ? 1 : undefined}
        minWidth={0}
        overflow="hidden"
        onMouseDown={leaveSidebar}
      >
      <ScrollBox ref={scrollRef} flexGrow={1} minHeight={0} scrollY stickyScroll={state.turns.length > 0} stickyStart="bottom" focusable={false} paddingX={1}>
        {openStateBody ?? (state.turns.length === 0 ? (
          <ASKGWelcome
            examples={examples}
            width={contentWidth}
            selectedIndex={inputFocused ? null : exampleIndex}
            onAsk={askAndCompose}
          />
        ) : (
          // The conversation reads in the reading column on the desktop and the web.
          <ReaderMeasure>{turns}</ReaderMeasure>
        ))}
      </ScrollBox>
      {prompts}
      {composer}
      </Box>
    </Box>
  );
}
