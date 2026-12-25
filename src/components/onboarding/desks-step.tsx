import { Box, useUiCapabilities } from "../../ui";
import { t } from "../../i18n";
import { useAppLanguage } from "../../i18n/react";
import { zhOnlyText } from "../../i18n/scoped-display";
import { DESKS, deskFunctions, type DeskKey } from "../../layout/desks";
import { MAX_DESK_PICKS } from "../../layout/desk-keys";
import { ToggleList } from "../toggle-list";

const TERMINAL_PADDING_X = 2;

/** Ticks or unticks a desk; the ticked ones keep the order they were ticked in. */
export function toggleDeskChoice(chosen: DeskKey[], key: DeskKey): DeskKey[] {
  if (chosen.includes(key)) return chosen.filter((entry) => entry !== key);
  return chosen.length < MAX_DESK_PICKS ? [...chosen, key] : chosen;
}

/** "What do you trade most?": one checkbox per desk, with the functions it opens. */
export function DesksStep({
  chosen,
  cursor,
  onCursor,
  onToggle,
  width,
}: {
  chosen: readonly DeskKey[];
  cursor: number;
  onCursor: (index: number) => void;
  onToggle: (key: DeskKey) => void;
  /** The terminal card's content width in cells, so a narrow window cuts each row instead of running label into detail. */
  width?: number;
}) {
  const language = useAppLanguage();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const full = chosen.length >= MAX_DESK_PICKS;
  return (
    <Box flexDirection="column" flexShrink={0} paddingX={desktop ? 0 : TERMINAL_PADDING_X} style={desktop ? { marginTop: 14 } : undefined}>
      <ToggleList
        items={DESKS.map((desk) => ({
          id: desk.key,
          label: t(desk.label),
          enabled: chosen.includes(desk.key),
          // Once three are ticked, the rest wait until one is unticked.
          disabled: full && !chosen.includes(desk.key),
          detail: deskFunctions(desk).join(" "),
        }))}
        selectedIdx={cursor}
        onSelect={onCursor}
        onToggle={(id) => onToggle(id as DeskKey)}
        showSelectedDescription={false}
        surface={desktop ? "framed" : undefined}
        remoteLabel={zhOnlyText("Desks", language)}
        width={desktop || width == null ? undefined : width - 2 * TERMINAL_PADDING_X}
      />
      {desktop ? null : <Box height={1} />}
    </Box>
  );
}
