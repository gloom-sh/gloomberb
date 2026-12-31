
export interface CommandBarMainSnapshot {
  query: string;
  selectedIdx: number;
}

export interface CommandBarFieldOption {
  /** When supplied, the caller owns the visible option text. Remote control reads the definition. */
  displayLabel?: () => string;
  label: string;
  value: string;
  description?: string;
}

interface CommandBarFieldDependency {
  key: string;
  value: string;
}

interface CommandBarFieldBase {
  id: string;
  label: string;
  description?: string;
  descriptionParams?: Record<string, string | number>;
  placeholder?: string;
  required?: boolean;
  dependsOn?: CommandBarFieldDependency[];
  clearOnChange?: string[];
}

export type CommandBarWorkflowField =
  | (CommandBarFieldBase & { type: "text" | "password" | "textarea" })
  | (CommandBarFieldBase & { type: "number"; allowNegative?: boolean })
  | (CommandBarFieldBase & { type: "toggle" })
  | (CommandBarFieldBase & { type: "select"; options: CommandBarFieldOption[] })
  | (CommandBarFieldBase & { type: "multi-select" | "ordered-multi-select"; options: CommandBarFieldOption[] });

export type CommandBarFieldValue = string | boolean | string[];

interface CommandBarRouteBase {
  restoreMain?: CommandBarMainSnapshot;
  /**
   * The bar opened on this screen from outside it (the ticker search key, a
   * click in the header): Esc closes the bar, back where the user was,
   * instead of showing the root screen they never saw.
   */
  launched?: boolean;
}

interface CommandBarModeRoute extends CommandBarRouteBase {
  kind: "mode";
  screen: "ticker-search" | "layout";
  query: string;
  selectedIdx: number;
  hoveredIdx: number | null;
  /** True once the user explicitly moved selection on this query. */
  navigated?: boolean;
  navigatedId?: string;
  payload?: Record<string, unknown>;
}

interface CommandBarPickerOption {
  id: string;
  label: string;
  /** Beside the label in its own column, as a listing's name sits by its symbol: EUR, Euro. */
  name?: string;
  detail?: string;
  description?: string;
  disabled?: boolean;
  /** The choice in effect now, marked "current" (the base currency set). */
  current?: boolean;
  /** Takes a press of its own; see `ResultItem.freshPress`. */
  freshPress?: boolean;
}

export interface CommandBarPickerRoute extends CommandBarRouteBase {
  kind: "picker";
  pickerId:
    | "layout-swap"
    | "open-watchlist"
    | "delete-watchlist"
    | "delete-portfolio"
    | "disconnect-broker"
    | "collection-listing"
    | "collection-target"
    | "broker-type"
    | "base-currency";
  title: string;
  query: string;
  selectedIdx: number;
  hoveredIdx: number | null;
  options: CommandBarPickerOption[];
  payload?: Record<string, unknown>;
}

/**
 * A form: fields, values and what submitting does. It opens in the form modal
 * (`components/form-modal`), never as a screen of the bar, so it is not a
 * `CommandBarRoute`. Confirms open there too (`openConfirmModal`).
 */
export interface CommandBarWorkflowRoute {
  kind: "workflow";
  workflowId: string;
  title: string;
  subtitle?: string;
  description?: string[];
  fields: CommandBarWorkflowField[];
  values: Record<string, CommandBarFieldValue>;
  activeFieldId: string | null;
  submitLabel: string;
  /** Replaces `submitLabel` while the values match, e.g. a choice with nothing to fill in. */
  submitLabels?: Array<{ dependsOn: CommandBarFieldDependency[]; label: string }>;
  cancelLabel?: string;
  pendingLabel?: string;
  successLabel?: string;
  pending: boolean;
  error: string | null;
  successBehavior?: "close" | "back";
  payload: {
    kind: "builtin" | "plugin-command" | "pane-template";
    actionId: string;
  };
  payloadMeta?: Record<string, unknown>;
}

export type CommandBarRoute =
  | CommandBarModeRoute
  | CommandBarPickerRoute;
