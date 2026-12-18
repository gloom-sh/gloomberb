import { useState } from "react";
import { Button, Icon, Prose, RatioBar, usePaneMenuItems } from "../../../../components";
import { MarkdownText } from "../../../../components/markdown-text";
import { t, tf } from "../../../../i18n";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, ScrollBox, Text, TextAttributes, useUiCapabilities } from "../../../../ui";
import { AnswerSources, answerSourceLabel } from "./answer-sources";
import { ASK_PROSE_STYLE, askQuestionStyle } from "./full-view-layout";
import type { ASKGAnswerSource } from "./sources";
import type { ToolDisplayContext } from "./tool-display";

// A dated, local example from NVIDIA's Q3 FY2027 results and call. Switching
// questions never starts a conversation or sends the reader's screen to Ask.
const EXAMPLES = [
  {
    question: "What drove NVIDIA’s growth?",
    answer: "Revenue more than doubled. Compute & Networking accounted for **$55.1B** of the **$58.8B** increase.",
    caption: "Revenue", change: "+103% YoY", unit: "B", prior: 57, current: 115.8, source: "FA",
  },
  {
    question: "How much did the cloud backlog grow?",
    answer: "NVIDIA CFO Colette Kress said the cloud industry’s backlog grew **25%** in three months.",
    caption: "Cloud industry backlog", change: "+25%", unit: "T", prior: 2, current: 2.5, source: "CALLS",
  },
  {
    question: "How big is Compute & Networking?",
    answer: "Compute & Networking brought in **$106B**. That’s about **92%** of NVIDIA’s revenue, up from 89% a year ago.",
    caption: "Compute & Networking revenue", change: "+108% YoY", unit: "B", prior: 50.9, current: 106, source: "FA",
  },
] as const;

export function GuestExamples({ width, context, onOpen }: {
  width: number;
  context: ToolDisplayContext;
  onOpen: (source: ASKGAnswerSource) => void;
}) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const [picked, setPicked] = useState<(typeof EXAMPLES)[number]>(EXAMPLES[0]);
  const others = EXAMPLES.filter((example) => example !== picked);
  const call = picked.source === "CALLS";
  const source: ASKGAnswerSource = {
    ref: 1, cites: [1], row: null,
    target: {
      kind: "pane", command: { code: picked.source, arg: "NVDA", options: {} },
      label: t(call ? "Earnings Calls" : "Financials"), icon: "",
    },
  };
  usePaneMenuItems("askg:examples", () => [
    { id: "open-source", label: tf("Open {label}", { label: answerSourceLabel(source, context) }), onSelect: () => onOpen(source) },
    ...others.map((example) => ({
      id: example.question, label: example.question, onSelect: () => setPicked(example),
    })),
  ], [picked, context, onOpen]);
  const inner = Math.max(1, width - 2);
  const title = picked.question;
  const rows = [
    { label: call ? "Q2 FY2027" : "Q3 FY2026", value: picked.prior, current: false },
    { label: "Q3 FY2027", value: picked.current, current: true },
  ];
  return (
    <ScrollBox key={title} scrollY flexGrow={1} minHeight={0}>
      <Box flexDirection="column" flexShrink={0} paddingX={1} style={{
        paddingBlock: "var(--gloom-space-md)", gap: "var(--gloom-space-sm)",
        maxWidth: "76ch", width: "100%", boxSizing: "border-box",
      }}>
        <Box flexDirection="row" gap={1} alignItems="center">
          <Icon name="ask" color={colors.borderFocused} />
          <Text fg={colors.borderFocused}>{t("Example")}</Text>
          <Box flexGrow={1} />
          <Text fg={colors.textDim}>NVDA · Q3 FY2027</Text>
        </Box>
        <Box style={askQuestionStyle(title)}>
          <Prose text={title} width={Math.min(inner, 74)} color={colors.textBright} figures={false} />
        </Box>
        <Box style={ASK_PROSE_STYLE}>
          <MarkdownText lineWidth={Math.min(inner, 74)} text={picked.answer} textColor={colors.text} strongColor={colors.textBright} />
        </Box>
        <Box flexDirection="column" style={{ gap: "var(--gloom-space-xs)", paddingTop: "var(--gloom-space-sm)" }}>
          <Box flexDirection="row" flexWrap="wrap" justifyContent="space-between" gap={1}>
            <Text fg={colors.text} attributes={TextAttributes.BOLD}>{picked.caption}</Text>
            <Text fg={colors.positive} attributes={TextAttributes.BOLD}>{picked.change}</Text>
          </Box>
          {rows.map(({ label, value, current }) => (
            <Box key={label} flexDirection="row" alignItems="center" justifyContent="space-between" gap={1}>
              <Text width={10} fg={colors.textDim}>{label}</Text>
              <RatioBar ratio={value / picked.current} width={nativePaneChrome ? Math.min(46, inner - 22) : inner - 20}
                color={current ? colors.borderFocused : colors.textMuted} thickness={8} track />
              <Text fg={current ? colors.textBright : colors.text} attributes={current ? TextAttributes.BOLD : undefined}
                width={8} style={{ textAlign: "right" }}>{("$" + value + picked.unit).padStart(8)}</Text>
            </Box>
          ))}
        </Box>
        <AnswerSources context={context} readNothing={false} width={inner} onOpen={onOpen} sources={[source]} />
        <Box flexDirection="column" style={{ gap: "var(--gloom-space-xs)", paddingTop: "var(--gloom-space-md)" }}>
          <Text fg={colors.textDim}>{t("More examples")}</Text>
          {others.map((example) => (
            <Button key={example.question} label={example.question} stopPropagation variant="plain" compact flush
              height="auto" onPress={() => setPicked(example)}>
              <Box flexDirection="row" alignItems="center" justifyContent="space-between" gap={1}
                style={{ width: "100%", minWidth: 0, paddingBlock: "var(--gloom-space-xs)" }}>
                <Text fg={colors.textBright} width={nativePaneChrome ? undefined : inner - 2} wrapText
                  style={{ fontFamily: "var(--gloom-font-reading)", fontSize: "var(--gloom-type-body)", textAlign: "left" }}>
                  {example.question}
                </Text>
                <Icon name="chevron-right" color={colors.textMuted} />
              </Box>
            </Button>
          ))}
        </Box>
      </Box>
    </ScrollBox>
  );
}
