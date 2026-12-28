import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { tPlugin } from "../../i18n";
import { useAppLanguage } from "../../i18n/react";
import type { DialogApi, PromptContext } from "../../ui/dialog";
import { logFailure } from "../../utils/log-failure";
import type { DataTableColumn } from "../ui";
import { ChoiceDialog, type ChoiceDialogChoice } from "../ui/choice-dialog";

type Column = DataTableColumn;
type ColumnPrompt = {
  title: string;
  choices: ChoiceDialogChoice[];
  selectedChoiceId?: string;
};

function columnName(column: Column): string {
  const translation = column.labelTranslation;
  if (translation) return tPlugin(translation.pluginId, translation.key, column.label);
  return column.displayLabel?.trim() || column.label.trim() || column.title || column.id;
}

// Dialogs live outside the table's React subtree. Publish the committed headers so the
// dialog also refreshes when the table renders after the language notification.
function columnSource(initial: readonly Column[]) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    read: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(columns: readonly Column[]) {
      current = columns;
      for (const listener of listeners) listener();
    },
  };
}

type BuildPrompt = (name: (column: Column) => string, columns: readonly Column[]) => ColumnPrompt;

function ColumnDialog({ source, build, context }: {
  source: ReturnType<typeof columnSource>;
  build: BuildPrompt;
  context: PromptContext<string>;
}) {
  useAppLanguage();
  const columns = useSyncExternalStore(source.subscribe, source.read);
  // Move targets keep their original numbers, but their names follow the current headers.
  const byId = new Map(columns.map((column) => [column.id, column]));
  const prompt = build((column) => columnName(byId.get(column.id) ?? column), columns);
  return <ChoiceDialog {...context} {...prompt} />;
}

export function useColumnDialog(columns: readonly Column[]) {
  const source = useMemo(() => columnSource(columns), []);
  useLayoutEffect(() => source.publish(columns), [columns, source]);
  return useMemo(() => async (dialog: DialogApi, build: BuildPrompt) => {
    const value = await dialog.prompt<string>({
      closeOnClickOutside: true,
      content: (context) => <ColumnDialog source={source} build={build} context={context} />,
    }).catch(logFailure("data-table", "Open column dialog failed"));
    return value || undefined;
  }, [source]);
}
