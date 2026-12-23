import { t } from "../../../../i18n";
import {
  Fragment,
  useCallback,
  useMemo,
  type ReactNode,
} from "react";
import {
  Box,
  Text,
  useUiCapabilities,
  type BoxRenderable,
} from "../../../../ui";
import {
  Button,
  IconButton,
  Prose,
} from "../../../../components";
import { MarkdownText } from "../../../../components/markdown-text";
import { READER_MEASURE_CHARACTERS } from "../../../../components/reader/reader-text";
import { useInlineTickers } from "../../../../state/hooks/inline-tickers";
import { useThemeColors } from "../../../../theme/theme-context";
import {
  answerReadNothing,
  CITED_LINK_SCHEME,
  linkCitations,
  SOURCE_LINK_SCHEME,
  sourceRefFromHref,
  type ASKGAnswerSource,
} from "./sources";
import { AnswerSources } from "./answer-sources";
import { AnswerArtifacts, PlacedBlock, useBlockColumn } from "./answer-artifacts";
import { ANSWER_BLOCK_INSET_CELLS, ANSWER_LEAD_STYLE, ANSWER_TABLE_STYLE, answerLead } from "./answer-block";
import { answerSegments } from "./placed-blocks";
import { type AppConfig } from "../../../../types/config";
import { AnswerPane } from "./answer-pane";
import { type ASKGAnswerPane } from "./answer-panes";
import {
  AnswerFollowUps,
} from "./answer-follow-ups";
import {
  ASK_HEADING_STYLE,
  ASK_LIST_GAP,
  ASK_PROSE_STYLE,
  useAskFullView,
} from "./full-view-layout";
import {
  canRetryASKGError,
  describeASKGError,
  type ASKGTurn,
  type ASKGTurnFeedback,
} from "./model";
import type { ASKGFeedbackRating, ASKGFeedbackReason } from "./protocol";
import { type ToolDisplayContext } from "./tool-display";
import { TurnProgress, TurnQuestion } from "./turn-parts";
import { upgradeLiftsCap, UPGRADE_KEY } from "./question-wall";

export const NO_SOURCES: readonly ASKGAnswerSource[] = [];
export const NO_FOLLOW_UPS: readonly string[] = [];

/** Rate the answer the keyboard is on: the selected one, else the latest. */
export const GOOD_ANSWER_KEY = "g";

export const BAD_ANSWER_KEY = "b";

/** Send the answer a thumbs down is open on. */
export const SHARE_ANSWER_KEY = "s";

/** `hint` is the footer's short form; the row and the pane menu say it in full. */
export const FEEDBACK_REASONS: ReadonlyArray<{ reason: ASKGFeedbackReason; label: string; hint: string; title: string; key: string }> = [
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
export const SHARE_DISCLOSURE = "Sends your question, this answer as written (it can mention your holdings) and which tools ran, not the data they returned.";

/** True when the only thing that changed between two transcripts is a rating. */
export function onlyFeedbackChanged(previous: readonly ASKGTurn[], next: readonly ASKGTurn[]): boolean {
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
export function answerStopId(turnId: string): string {
  return `answer:${turnId}`;
}

/**
 * The rating under a finished answer: two quiet thumbs, and after a thumbs
 * down the reasons and the one action that sends the answer, with a line that
 * says what goes and what never does. Keys show beside the thumbs on the
 * answer the keyboard would rate.
 */
export function AnswerFeedback({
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
export function isSourceLink(href: string): boolean {
  return href.startsWith(SOURCE_LINK_SCHEME) || href.startsWith(CITED_LINK_SCHEME);
}

/** A citation is pressed when its source opens a pane. */
export function opensSource(href: string): boolean {
  return href.startsWith(SOURCE_LINK_SCHEME);
}

/** A pane the answer placed, where this client draws panes and the words name one it has; nothing otherwise. */
export function AnswerPaneBlock({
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

export function TurnView({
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
