import { useKeybindings } from "../../app/keybindings";
import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useUiHost, type InputRenderable } from "../../ui";
import { type DialogAnchor, type DialogApi, type PromptContext, useDialogKeyboard } from "../../ui/dialog";
import { useThemeColors } from "../../theme/theme-context";
import { logFailure } from "../../utils/log-failure";
import { getLanguage, t, type AppLanguage } from "../../i18n";
import { useAppLanguage } from "../../i18n/react";
import { zhOnlyText } from "../../i18n/scoped-display";
import { displayWidth } from "../../utils/format";
import { DialogFrame, fitDialogWidth } from "./frame";
import { ListView, listCursorMove, type ListViewItem } from "./list-view";
import { clampIndex } from "../../utils/math";
import { displayOption } from "./option-display";
import { withChoiceGroupHeadings } from "./choice-groups";
import { TextField } from "./fields";
import { isTextKey } from "../../utils/keyboard";

export interface ChoiceDialogChoice {
  /** False for names supplied by the user. */
  translate?: boolean;
  id: string;
  label: string;
  displayLabel?: string;
  displayDescription?: string;
  /** Heading for consecutive choices in the same group. */
  group?: string;
  description?: string;
  detail?: string;
  /** Other words typing in the filter box finds the choice by, never shown: `nrr` for Net revenue retention. */
  keywords?: readonly string[];
  disabled?: boolean;
  /** Tints the label, e.g. a status in its tone. */
  color?: string;
}

export interface ChoiceDialogProps extends PromptContext<string> {
  title: string;
  choices: ChoiceDialogChoice[];
  selectedChoiceId?: string;
  footer?: string;
  bgColor?: string;
}

const MAX_VISIBLE_CHOICE_ROWS = 12;

function getChoiceDescription(choice: ChoiceDialogChoice | undefined): string {
  return choice?.description ?? "";
}

/** A choice's words as the dialog draws them: Chinese to a Simplified Chinese reader, as given to every other. */
function shownText(choice: ChoiceDialogChoice | undefined, text: string, language: AppLanguage): string {
  return choice?.translate === false ? text : zhOnlyText(text, language);
}

/** What typing in a long list's filter box matches: the words on the row, its group and its keywords. */
export function choiceMatches(
  choice: ChoiceDialogChoice,
  needle: string,
  language: AppLanguage = getLanguage(),
): boolean {
  // The list draws its words in Chinese, so a Chinese reader finds a choice by those too.
  const drawn = [choice.label, choice.group ?? "", choice.description ?? "", choice.detail ?? ""].map((text) => shownText(choice, text, language));
  return [choice.label, choice.group, choice.description, choice.detail, choice.displayLabel, choice.displayDescription, ...(choice.keywords ?? []), ...drawn]
    .some((text) => text?.toLowerCase().includes(needle));
}

/** The rows a list shows for what is typed in its filter box (all of them for nothing). */
function choiceItems(choices: ChoiceDialogChoice[], needle: string, language: AppLanguage): ListViewItem[] {
  const shown = needle ? choices.filter((choice) => choiceMatches(choice, needle, language)) : choices;
  // Group by the original name before translating the heading or its rows.
  return withChoiceGroupHeadings(shown).map((choice) => {
    if ("kind" in choice) return choice.translate ? displayOption(choice, language) : choice;
    if (choice.translate === undefined && choice.displayLabel === undefined && choice.displayDescription === undefined) return choice;
    return {
      ...displayOption(choice, language),
      detail: choice.detail && shownText(choice, choice.detail, language),
    };
  });
}

const filterNeedle = (filter: string) => filter.trim().toLowerCase();

/** The first row Enter can choose. */
function firstChoiceIndex(items: ListViewItem[]): number {
  return items.findIndex((item) => item.kind !== "heading" && !item.disabled);
}

function getInitialChoiceIndex(choices: ListViewItem[], selectedChoiceId: string | undefined): number {
  if (!selectedChoiceId) return choices.findIndex((choice) => !choice.disabled);
  const selectedIndex = choices.findIndex((choice) => choice.id === selectedChoiceId && choice.kind !== "heading");
  return selectedIndex >= 0 ? selectedIndex : choices.findIndex((choice) => choice.kind !== "heading");
}

function choiceDialogWidth(title: string, choices: ChoiceDialogChoice[], language: AppLanguage): number {
  // A Chinese character takes two cells.
  const cells = (text = "") => language === "zh-CN" ? displayWidth(text) : text.length;
  const contentWidth = Math.max(
    cells(title),
    ...choices.map((choice) => {
      const label = choice.displayLabel ?? shownText(choice, choice.label, language);
      return cells(label) + (choice.detail ? cells(shownText(choice, choice.detail, language)) + 4 : 0);
    }),
    ...choices.map((choice) => cells(choice.displayDescription ?? shownText(choice, getChoiceDescription(choice), language))),
    ...choices.map((choice) => cells(shownText(choice, choice.group ?? "", language))),
  );
  return Math.max(34, Math.min(76, contentWidth + 4));
}

export function ChoiceDialog({
  resolve,
  title,
  choices,
  selectedChoiceId,
  footer,
  bgColor,
}: ChoiceDialogProps) {
  const language = useAppLanguage();
  const colors = useThemeColors();
  const navigation = useKeybindings();
  const desktop = useUiHost().kind === "desktop-web";
  // A list longer than its rows gets a filter box over it in the terminal, as a long
  // multi-select has (review, 12 Nov 2026: EQS's forty fields had none).
  const searchable = !desktop && choices.length > MAX_VISIBLE_CHOICE_ROWS;
  const [filter, setFilter] = useState("");
  const filterRef = useRef<InputRenderable | null>(null);
  const needle = searchable ? filterNeedle(filter) : "";
  const items = useMemo(() => choiceItems(choices, needle, language), [choices, language, needle]);
  const [index, setIndex] = useState(() =>
    clampIndex(getInitialChoiceIndex(items, selectedChoiceId), items.length, -1)
  );
  const selectedIndex = clampIndex(index, items.length, -1);
  const selectedChoice = selectedIndex >= 0 ? items[selectedIndex] : undefined;
  // Terminal input can deliver navigation and Enter before React renders, so
  // the keys read the rows and the cursor as last set, not as last drawn.
  const cursor = useRef(selectedIndex);
  const shown = useRef(items);
  shown.current = items;
  const selectIndex = (next: number) => { cursor.current = next; setIndex(next); };
  const width = useMemo(() => choiceDialogWidth(title, choices, language), [choices, language, title]);
  // The line under the list is kept only by a dialog whose choices say something there, so it is never a blank
  // row; read off every choice, so the dialog keeps its height when a filter matches none.
  const described = useMemo(() => choices.some((choice) => !!(choice.displayDescription ?? choice.description)), [choices]);

  useEffect(() => {
    selectIndex(clampIndex(cursor.current, items.length, -1));
  }, [items.length]);
  // A narrowed list starts on its first match, from the keystroke on: Enter
  // straight after typing takes it, never the row the cursor was on before.
  const changeFilter = (next: string) => {
    setFilter(next);
    const nextNeedle = filterNeedle(next);
    shown.current = choiceItems(choices, nextNeedle, language);
    selectIndex(nextNeedle ? firstChoiceIndex(shown.current) : clampIndex(cursor.current, shown.current.length, -1));
  };

  const activateChoice = (choice: ChoiceDialogChoice | undefined) => {
    if (!choice || choice.disabled) return;
    resolve(choice.id);
  };

  const listHeight = searchable ? MAX_VISIBLE_CHOICE_ROWS : Math.min(Math.max(items.length, 1), MAX_VISIBLE_CHOICE_ROWS);
  const list = (
    <ListView
      items={items}
      selectedIndex={selectedIndex}
      bgColor={bgColor ?? colors.bg}
      emptyMessage={t(needle ? "No matches" : "No choices.")}
      remoteLabel={title}
      rowGap={0}
      surface="framed"
      height={listHeight}
      scrollable={items.length > MAX_VISIBLE_CHOICE_ROWS}
      selectOnHover
      onSelect={selectIndex}
      onActivate={activateChoice}
    />
  );

  useDialogKeyboard((event) => {
    if (searchable) {
      // The box owns every key that types or edits text; the list keeps the rest, Home and End too.
      const typing = event.targetEditable === true;
      const editsText = isTextKey(event)
        || (typing && ["backspace", "delete", "left", "right"].includes(event.name ?? ""));
      const backsUp = !typing && filter !== "" && (event.name === "backspace" || event.name === "delete");
      if (editsText || backsUp) {
        if (!typing) filterRef.current?.focus?.();
        return;
      }
    }
    event.stopPropagation();
    const move = listCursorMove(event, MAX_VISIBLE_CHOICE_ROWS - 1, navigation);
    const rows = shown.current;
    if (move) {
      selectIndex(move(rows, cursor.current));
    } else if (event.name === "enter" || event.name === "return") {
      activateChoice(rows[clampIndex(cursor.current, rows.length, -1)]);
    } else if (event.name === "escape") {
      resolve("");
    }
  }, searchable ? { allowEditable: true } : undefined);

  return (
    <DialogFrame title={title} footer={footer} showTitleDivider={false} onClose={() => resolve("")}>
      {/* Never wider than the dialog: a phone is narrower than the cells asked for. The terminal's list spans its box,
          60 columns, so its scrollbar runs down the box's edge rather than through the middle of it. */}
      <Box flexDirection="column" {...(desktop ? { style: { width: fitDialogWidth(width) } } : { width: "100%" })}>
        {searchable ? (
          <Box marginBottom={1}>
            <TextField inputRef={filterRef} value={filter} placeholder={zhOnlyText("Filter", language)} focused onChange={changeFilter} />
          </Box>
        ) : null}
        {/* Held at the whole list's height, so the dialog does not jump as the filter narrows it, "No matches" too. */}
        {desktop ? list : <Box height={listHeight} flexDirection="column">{list}</Box>}
        {described ? (
          <>
            <Box height={1} />
            <Text fg={colors.textDim} wrapText>{shownText(selectedChoice, getChoiceDescription(selectedChoice), language)}</Text>
          </>
        ) : null}
      </Box>
    </DialogFrame>
  );
}

export type ChoiceDialogOptions = Omit<ChoiceDialogProps, keyof PromptContext<string>> & {
  closeOnClickOutside?: boolean;
  /** The control's cell, which the terminal opens the list beside (DialogOptions.anchor). */
  anchor?: DialogAnchor | null;
  /** Subsystem tag for failure logging when opening the dialog fails. */
  logSource?: string;
  logMessage?: string;
};

/** Opens a ChoiceDialog and resolves the chosen id, or undefined when dismissed or cancelled. */
export async function choiceDialog(
  dialog: DialogApi,
  { closeOnClickOutside = true, anchor, logSource = "ui.choice-dialog", logMessage = "Open choice dialog failed", ...props }: ChoiceDialogOptions,
): Promise<string | undefined> {
  const value = await dialog.prompt<string>({
    closeOnClickOutside,
    ...anchor ? { anchor } : {},
    content: (context: PromptContext<string>) => <ChoiceDialog {...context} {...props} />,
  }).catch(logFailure(logSource, logMessage));
  return value || undefined;
}
