import { t, tc } from "../../../../i18n";
import { useState } from "react";
import { Button, DialogFrame, Icon, type IconName } from "../../../../components";
import { DialogActions } from "../../../../components/ui/dialog-actions";
import { fitDialogWidth } from "../../../../components/ui/frame";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, TextAttributes, useRendererHost } from "../../../../ui";
import { useDialogKeyboard, type AlertContext } from "../../../../ui/dialog";
import { isPlainKey } from "../../../../utils/keyboard";
import { logFailure } from "../../../../utils/log-failure";
import { ASK_LABEL_STYLE } from "./full-view-layout";

/**
 * What Ask sends, in full: opened from the information buttons of the Ask
 * tab, its menu and the What Ask Sends command. It says, for the signals of
 * the first look and for a question, what leaves the device, what does not,
 * and what is never done with it. The data signals are turned off and on
 * here, beside what that changes.
 *
 * Every line is a statement of what the code does, so a change to what is
 * sent changes this text with it: the names the first look reads
 * (signals.ts `askgFirstLookNames`, asked.ts, market-names.ts), the signals'
 * request (signal-feed.ts and the route that answers it), a question's
 * context (pane-session.ts, user-data.ts) and the accounts Ask goes without
 * (broker-scope.ts).
 * Desktop only, as the tab is, and laid out in CSS from the tokens.
 */

const PRIVACY_URL = "https://gloom.sh/privacy";
/** The body's width, in cells. */
const WIDTH = 78;

/** What happens to a thing: it leaves the device, it does not, or it is kept in the account. */
type Fate = "sent" | "not" | "kept";
interface Line {
  fate: Fate;
  label: string;
  text: string;
}

const FATE_ICONS: Record<Fate, IconName> = { sent: "send", not: "lock", kept: "cloud" };

const SIGNALS_ON: readonly Line[] = [
  {
    fate: "sent",
    label: "Sent",
    text: "The symbols and exchanges of what your account holds and watches, of the tickers you opened last and those you asked about in the last month, and of a fixed list of markets and large companies, to look up prices and data signals. A company page or a cited company in an answer can also look up that company's signals.",
  },
  { fate: "not", label: "Not sent", text: "How much you hold, what you paid, what it is worth, or what your portfolios, watchlists and accounts are called." },
  { fate: "kept", label: "Kept", text: "The tickers your questions were about, for a month, with your settings." },
  {
    fate: "not",
    label: "Not kept",
    text: "The data signals lookup does not store or log your list or pass it to an AI model. Data signals are written ahead of time, once per name, for everyone.",
  },
];
const SIGNALS_OFF: readonly Line[] = [
  { fate: "not", label: "Off", text: "First look sends no tickers and keeps none from your questions. Any signals still shown use prices already on this device." },
];
const QUESTIONS: readonly Line[] = [
  {
    fate: "sent",
    label: "Sent",
    text: "Your question (including the dated summary if you ask from a signal), the ticker on screen or the pane you attached, your About you note, and the names and IDs of portfolios and broker accounts linked to your signed-in account (for a broker account, its number).",
  },
  { fate: "sent", label: "If needed", text: "What the answer has to read to reply, such as your holdings." },
  { fate: "sent", label: "Sent to", text: "Gloom, and the AI provider whose model writes the answer." },
  { fate: "kept", label: "Kept", text: "The conversation, in your account, until you delete it." },
  { fate: "not", label: "Not used", text: "To train AI models: Gloom does not train on your questions, answers or workspace." },
];
const NOTES = [
  "A broker account set to Keep on this device is left out of both.",
  "Cloud sync is separate: it keeps your workspace, positions included, in your account for your other devices. Signals never read that copy.",
] as const;

const BODY_STYLE = { width: fitDialogWidth(WIDTH), gap: "var(--gloom-space-lg)" } as const;
const BLOCK_STYLE = { gap: "var(--gloom-space-sm)" } as const;
const HEAD_STYLE = { gap: "var(--gloom-space-sm)", minHeight: "calc(1.5 * var(--cell-h))" } as const;
const LINES_STYLE = {
  display: "grid",
  gridTemplateColumns: "calc(11 * var(--cell-w)) minmax(0, 1fr)",
  columnGap: "var(--gloom-space-sm)",
  rowGap: "var(--gloom-space-sm)",
} as const;
const LABEL_CELL_STYLE = { gap: "var(--gloom-space-xs)", height: "var(--cell-h)" } as const;
const TEXT_STYLE = { display: "block" } as const;
const NOTES_STYLE = {
  borderTop: "1px solid var(--gloom-hairline)",
  paddingTop: "var(--gloom-space-md)",
  gap: "var(--gloom-space-xs)",
} as const;

function Lines({ lines }: { lines: readonly Line[] }) {
  const colors = useThemeColors();
  return (
    <Box style={LINES_STYLE}>
      {lines.flatMap((line) => {
        const ink = line.fate === "not" ? colors.positive : colors.textBright;
        return [
          <Box key={`${line.label}:label`} flexDirection="row" alignItems="center" style={LABEL_CELL_STYLE}>
            <Icon name={FATE_ICONS[line.fate]} size={11} color={ink} />
            <Text fg={ink} selectable={false} style={ASK_LABEL_STYLE}>{tc("ask-data", line.label)}</Text>
          </Box>,
          <Text key={`${line.label}:text`} fg={colors.text} wrapText style={TEXT_STYLE}>{t(line.text)}</Text>,
        ];
      })}
    </Box>
  );
}

export function AskDataExplainedDialog({
  dismiss,
  signalsOn: signalsOnAtOpen,
  onSignals,
}: AlertContext & {
  /** The data signals are on. */
  signalsOn: boolean;
  /** Turns the data signals on or off; the dialog stays, and says what holds now. */
  onSignals: (on: boolean) => void;
}) {
  const colors = useThemeColors();
  const renderer = useRendererHost();
  const [signalsOn, setSignalsOn] = useState(signalsOnAtOpen);
  useDialogKeyboard((event) => {
    if (!isPlainKey(event, "escape", "enter", "return")) return;
    event.preventDefault();
    event.stopPropagation();
    dismiss();
  });
  const setSignals = (on: boolean) => {
    setSignalsOn(on);
    onSignals(on);
  };
  return (
    <DialogFrame title="What Ask sends" desktopFooter={null} onClose={dismiss}>
      <Box flexDirection="column" style={BODY_STYLE}>
        <Box flexDirection="column" data-gloom-role="askg-data-signals" style={BLOCK_STYLE}>
          <Box flexDirection="row" alignItems="center" style={HEAD_STYLE}>
            <Text fg={colors.textBright} attributes={TextAttributes.BOLD} selectable={false}>{t("Signals on the first look")}</Text>
            <Box flexGrow={1} />
            <Button
              label={signalsOn ? "Turn off data signals" : "Turn on data signals"}
              displayLabel={t(signalsOn ? "Turn off" : "Turn on")}
              variant="secondary"
              compact
              onPress={() => setSignals(!signalsOn)}
            />
          </Box>
          <Lines lines={signalsOn ? SIGNALS_ON : SIGNALS_OFF} />
        </Box>
        <Box flexDirection="column" data-gloom-role="askg-data-questions" style={BLOCK_STYLE}>
          <Box flexDirection="row" alignItems="center" style={HEAD_STYLE}>
            <Text fg={colors.textBright} attributes={TextAttributes.BOLD} selectable={false}>{t("A question you ask")}</Text>
          </Box>
          <Lines lines={QUESTIONS} />
        </Box>
        <Box flexDirection="column" style={NOTES_STYLE}>
          {NOTES.map((note) => <Text key={note} fg={colors.textDim} wrapText style={TEXT_STYLE}>{t(note)}</Text>)}
        </Box>
        <DialogActions alignEnd>
          <Button
            label="Privacy policy"
            variant="secondary"
            onPress={() => {
              renderer.openExternal(PRIVACY_URL).catch(logFailure("cloud.askg.data-explained", "Open the privacy policy failed"));
            }}
          />
          <Button label="Done" variant="primary" desktopShortcut="Enter" onPress={dismiss} />
        </DialogActions>
      </Box>
    </DialogFrame>
  );
}
