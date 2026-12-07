import type { AppConfig, LayoutConfig, PaneInstanceConfig } from "./config";
import type { AppNotificationRequest } from "./plugin-notifications";

export interface PaneSettingsContext {
  config: AppConfig;
  layout: LayoutConfig;
  paneId: string;
  paneType: string;
  pane: PaneInstanceConfig;
  settings: Record<string, unknown>;
  paneState: Record<string, unknown>;
  activeTicker: string | null;
  activeCollectionId: string | null;
  /**
   * True where an action on these settings gets `promptSecret`. A plugin that also loads on older hosts, which leave
   * this unset, lists a row that asks for a secret only when it is true.
   */
  canPromptSecret?: boolean;
}

export interface PaneSettingOption {
  value: string;
  label: string;
  description?: string;
}

interface PaneSettingFieldBase {
  key: string;
  label: string;
  description?: string;
  storage?: "pane" | "plugin";
  /** Keys in the same storage scope that should be reset when this value changes. */
  clearOnChange?: string[];
}

interface PaneSettingToggleField extends PaneSettingFieldBase {
  type: "toggle";
}

export interface PaneSettingTextField extends PaneSettingFieldBase {
  type: "text";
  placeholder?: string;
}

interface PaneSettingSelectField extends PaneSettingFieldBase {
  type: "select";
  options: PaneSettingOption[];
  /** The option an unset value reads as: shown as the current choice, and where the picker starts. */
  defaultValue?: string;
}

interface PaneSettingMultiSelectField extends PaneSettingFieldBase {
  type: "multi-select";
  options: PaneSettingOption[];
  /** A long list: a filter box, each description beside its label. */
  searchable?: boolean;
}

interface PaneSettingOrderedMultiSelectField extends PaneSettingFieldBase {
  type: "ordered-multi-select";
  options: PaneSettingOption[];
  /** A long list: a filter box, each description beside its label and each selection's position. */
  searchable?: boolean;
}

/** What an action row says of its own action (docs/pane-conventions.md, "Row messages"). */
export interface PaneSettingRowNote {
  /** A short state, where the row's action label is: `Connecting…`, `Sign-in failed`. */
  status: string;
  /** The full reason or the next step, in place of the row's description. */
  text?: string;
  tone: "warning" | "negative";
}

/** What an action asks for with `promptSecret`. */
export interface PaneSettingSecretPrompt {
  /** The dialog's title, naming the secret: `Google Gemini API key`. */
  title: string;
  /** One short line with the field: where to get the secret. */
  description?: string;
  placeholder?: string;
}

export interface PaneSettingActionContext extends PaneSettingsContext {
  surface: "pane-dialog" | "command-bar";
  close(): void;
  openCommandBar(query?: string): void;
  notify(notification: AppNotificationRequest): void;
  /** Says on the row the action runs from what it is doing or what stopped it, or clears that with null. */
  setRowNote?(note: PaneSettingRowNote | null): boolean;
  /**
   * Asks for a secret, such as an API key, in a masked field over the settings, and resolves with what was entered
   * (trimmed), or null when it was dismissed. Its characters are never drawn, and the host does not keep the value:
   * it is not written to settings or config, logged, or listed in the remote UI tree. It goes to this action only,
   * which stores it where secrets belong (a credential store), never in pane or plugin settings.
   */
  promptSecret?(prompt: PaneSettingSecretPrompt): Promise<string | null>;
}

export type PaneSettingActionHandler = (
  context: PaneSettingActionContext,
) => void | Promise<void>;

export type PaneSettingActionField = Omit<PaneSettingFieldBase, "storage" | "clearOnChange"> & {
  type: "action";
  actionId: string;
  actionLabel?: string;
  disabled?: boolean;
  action: PaneSettingActionHandler;
};

export type PaneSettingField =
  | PaneSettingToggleField
  | PaneSettingTextField
  | PaneSettingSelectField
  | PaneSettingMultiSelectField
  | PaneSettingOrderedMultiSelectField
  | PaneSettingActionField;

export interface PaneSettingsDef {
  title?: string;
  values?: Record<string, unknown>;
  fields: PaneSettingField[];
  applyValue?: (
    settings: Record<string, unknown>,
    field: PaneSettingField,
    value: unknown,
    context: PaneSettingsContext,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
}
