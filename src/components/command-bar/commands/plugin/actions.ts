import { useCallback } from "react";
import type { PluginRegistry } from "../../../../plugins/registry";
import type { CommandDef, CommandResultDef } from "../../../../types/plugin";
import type { OpenInlineConfirm } from "../../routing/confirm";
import type { CommandBarEnvironment } from "../../surface/environment";
import { looksDestructiveCommand } from "../../helpers";
import type { ResultItem } from "../../list/model";
import {
  buildPluginCommandItem,
  buildPluginCommandResultItem,
  getAvailablePluginCommandsForState,
  runPluginCommandDirect as runPluginCommandDirectAction,
} from "./items";
import type { FormModalRequest } from "../../../form-modal";
import { getLanguage } from "../../../../i18n";
import {
  pluginsTemplate,
  pluginsText,
} from "../../../../plugins/builtin/app/plugin-marketplace/display";

interface UseCommandBarPluginCommandActionsOptions {
  env: CommandBarEnvironment;
  closeAll: (options?: { revertThemePreview?: boolean }) => void;
  notify: (body: string, options?: { type?: "info" | "success" | "error" }) => void;
  openForm: (request: FormModalRequest) => void;
  openInlineConfirm: OpenInlineConfirm;
  pluginRegistry: PluginRegistry;
}

export function useCommandBarPluginCommandActions({
  env,
  closeAll,
  notify,
  openForm,
  openInlineConfirm,
  pluginRegistry,
}: UseCommandBarPluginCommandActionsOptions) {
  const { activeCollectionId, activeTickerSymbol, state: { config } } = env;
  const resolvePluginCommandConfirm = useCallback((command: CommandDef) => {
    const context = {
      config,
      layout: config.layout,
      activeTicker: activeTickerSymbol,
      activeCollectionId,
    };
    if (typeof command.confirm === "function") {
      return command.confirm(context);
    }
    if (command.confirm) {
      return command.confirm;
    }
    if (!looksDestructiveCommand(command)) {
      return null;
    }
    const language = getLanguage();
    return {
      title: command.label,
      body: [command.description || pluginsTemplate("Run {command}?", {
        command: language === "zh-CN" ? command.label : command.label.toLowerCase(),
      }, language)],
      confirmLabel: command.label,
      cancelLabel: pluginsText("Back", language),
      tone: "danger" as const,
    };
  }, [activeCollectionId, activeTickerSymbol, config]);

  const openPluginCommandWorkflow = useCallback((
    command: CommandDef,
    options?: { values?: Record<string, string> },
  ) => {
    if (!command.wizard || command.wizard.length === 0) return;
    openForm({ kind: "plugin-command", commandId: command.id, values: options?.values });
  }, [openForm]);

  const getAvailablePluginCommands = useCallback((): CommandDef[] => {
    return getAvailablePluginCommandsForState(pluginRegistry, config.disabledPlugins || []);
  }, [config.disabledPlugins, pluginRegistry]);

  const runPluginCommandDirect = useCallback(async (
    command: CommandDef,
    values?: Record<string, string>,
  ) => {
    await runPluginCommandDirectAction({
      closeAll,
      command,
      notify,
      pluginRegistry,
      values,
    });
  }, [closeAll, notify, pluginRegistry]);

  const createPluginCommandItem = useCallback((
    command: CommandDef,
    options?: { shortcutArg?: string },
  ): ResultItem => buildPluginCommandItem({
    activeTicker: activeTickerSymbol,
    command,
    notify,
    openInlineConfirm,
    openPluginCommandWorkflow,
    pluginRegistry,
    resolvePluginCommandConfirm,
    runPluginCommandDirect,
    shortcutArg: options?.shortcutArg,
  }), [
    activeTickerSymbol,
    notify,
    openInlineConfirm,
    openPluginCommandWorkflow,
    pluginRegistry,
    resolvePluginCommandConfirm,
    runPluginCommandDirect,
  ]);

  const createPluginCommandResultItem = useCallback((
    command: CommandDef,
    result: CommandResultDef,
  ): ResultItem => buildPluginCommandResultItem({
    closeAll,
    command,
    notify,
    pluginRegistry,
    result,
  }), [closeAll, notify, pluginRegistry]);

  const pluginCommandResultItems = useCallback((
    command: CommandDef,
    shortcutArg: string,
  ): ResultItem[] => {
    const results = command.buildResults?.(shortcutArg) ?? [];
    return results.map((result) => createPluginCommandResultItem(command, result));
  }, [createPluginCommandResultItem]);

  const pluginCommandItems = useCallback((): ResultItem[] => {
    return getAvailablePluginCommands().map((command) => createPluginCommandItem(command));
  }, [createPluginCommandItem, getAvailablePluginCommands]);

  return {
    createPluginCommandItem,
    getAvailablePluginCommands,
    openPluginCommandWorkflow,
    pluginCommandItems,
    pluginCommandResultItems,
  };
}
