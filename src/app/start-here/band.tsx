import { useEffect } from "react";
import { Box, Text, TextAttributes, useActionShortcut } from "../../ui";
import { Button } from "../../components/ui/button";
import { Icon, IconButton } from "../../components/ui/icon";
import { t, tf } from "../../i18n";
import { useAppLanguage } from "../../i18n/react";
import { useViewport } from "../../react/input";
import { useThemeColors } from "../../theme/theme-context";
import { bindStartHereKeys } from "./keys";
import { START_HERE_STEPS, type StartHereStep } from "./model";
import type { StartHere } from "./use-start-here";

/** From this width (in cells) the three steps stand side by side; under it the band shows the next one. */
const WIDE_COLUMNS = 118;

/** The band's rows, which the panes give up while it shows. */
export function startHereRows(start: StartHere, width: number): number {
  if (!start.view) return 0;
  return width >= WIDE_COLUMNS ? 3 : 4;
}

function stepCopy(step: StartHereStep, { company, versus, signedIn }: NonNullable<StartHere["view"]>): { title: string; detail: string } {
  if (step === "company") return { title: t("Open another company"), detail: t("Type its name or ticker") };
  if (step === "compare") {
    return { title: tf("Compare {company} with the {index}", { company, index: versus }), detail: t("The past year on one chart") };
  }
  return { title: tf("Ask why {company} is moving", { company }), detail: signedIn ? t("Gloom answers here") : t("Gloom answers, with a free account") };
}

/**
 * The band a first visit to the browser app gets above its panes (see model.ts). The browser's only, so it is drawn
 * for the web alone.
 */
export function StartHereBand({ start }: { start: StartHere }) {
  useAppLanguage();
  const colors = useThemeColors();
  const { width } = useViewport();
  const searchKey = useActionShortcut("command-bar");
  const { view, run, close } = start;
  const next = START_HERE_STEPS.find((step) => !view?.done.includes(step));
  useEffect(() => {
    if (!view) return;
    return bindStartHereKeys({ open: () => (next ? run(next) : close()), dismiss: close });
  }, [close, next, run, view]);
  if (!view) return null;

  const wide = width >= WIDE_COLUMNS;
  const count = view.done.length;
  const progress = !next ? t("All done") : count > 0 ? tf("{done} of {total} done", { done: count, total: START_HERE_STEPS.length }) : t("Three quick things");
  const closeButton = <IconButton icon="close" label="Close" onPress={close} />;
  const card = (step: StartHereStep) => {
    const done = view.done.includes(step);
    const { title, detail } = stepCopy(step, view);
    return (
      <Box key={step} flexGrow={1} flexBasis={0} minWidth={0} flexDirection="row" data-gloom-role="start-here-step">
      <Button label={title} height="42px" disabled={done} stopPropagation onPress={() => run(step)}>
        <Box flexDirection="row" alignItems="center" width="100%" minWidth={0} style={{ gap: "var(--gloom-space-sm)", textAlign: "left" }}>
          <Box
            alignItems="center"
            justifyContent="center"
            flexShrink={0}
            style={{
              width: "22px",
              height: "22px",
              borderRadius: "var(--gloom-radius-full)",
              boxShadow: `inset 0 0 0 1px ${done ? colors.positive : step === next ? "var(--gloom-accent)" : "var(--gloom-control-border)"}`,
            }}
          >
            {done
              ? <Icon name="check" color={colors.positive} />
              : <Text fg={step === next ? colors.textBright : colors.textDim}>{String(START_HERE_STEPS.indexOf(step) + 1)}</Text>}
          </Box>
          <Box flexDirection="column" flexGrow={1} minWidth={0}>
            <Text fg={done ? colors.textMuted : colors.textBright} attributes={done ? 0 : TextAttributes.BOLD} wrapMode="none" truncate>{title}</Text>
            <Text fg={done ? colors.textMuted : colors.textDim} wrapMode="none" truncate>{done ? t("Done") : detail}</Text>
          </Box>
        </Box>
      </Button>
      </Box>
    );
  };
  // A narrow window is most often a phone, which has no key to press.
  const more = wide && searchKey
    ? tf("Press {key} to open anything else.", { key: searchKey })
    : t("Search at the top opens anything else.");
  const lead = <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapMode="none">{t("Start here")}</Text>;

  return (
    <Box
      flexDirection={wide ? "row" : "column"}
      height={wide ? 3 : 4}
      flexShrink={0}
      backgroundColor={colors.panel}
      data-gloom-role="start-here"
      data-wide={wide ? "true" : undefined}
    >
      {wide ? <>
        <Box flexDirection="column" flexShrink={0}>
          {lead}
          <Text fg={colors.textDim} wrapMode="none">{progress}</Text>
        </Box>
        <Box flexDirection="row" flexGrow={1} minWidth={0} style={{ gap: "var(--gloom-space-sm)" }}>
          {next ? START_HERE_STEPS.map(card) : <Text fg={colors.text}>{more}</Text>}
        </Box>
        {closeButton}
      </> : <>
        <Box flexDirection="row" alignItems="center" height={1} style={{ gap: "var(--gloom-space-sm)" }}>
          {lead}
          <Text fg={colors.textDim} wrapMode="none">{progress}</Text>
          <Box flexGrow={1} />
          {closeButton}
        </Box>
        <Box flexDirection="row" minWidth={0}>
          {next ? card(next) : <Text fg={colors.text}>{more}</Text>}
        </Box>
      </>}
    </Box>
  );
}
