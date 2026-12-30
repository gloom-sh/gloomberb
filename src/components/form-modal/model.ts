import { collectionAddTitle } from "../command-bar/workflow/collection-symbol";
import { readOpenedListingChoice, readOpenedListingTicker } from "../command-bar/workflow/portfolio-position";
import {
  getFirstVisibleFieldId,
  getVisibleWorkflowFields,
  getWorkflowFieldDescription,
  keysClearedByChange,
} from "../command-bar/workflow/fields";
import type {
  CommandBarFieldValue,
  CommandBarWorkflowField,
  CommandBarWorkflowRoute,
} from "../command-bar/workflow/types";
import type { ReactNode } from "react";
import { displayWidth } from "../../utils/format";
import { splitLongTextSegmentByDisplayWidth, wrapTextLines } from "../../utils/text-wrap";
import { positionQuantityLabel } from "../../portfolio/mutations";
import { getLanguage, t, tc, tf } from "../../i18n";
import { zhOnlyTemplate } from "../../i18n/scoped-display";
import { commandWords } from "../command-bar/commands/plugin/items";
import { translatedUiError } from "../../utils/ui-error-text";
import type { DialogKeyHint } from "../ui/frame";

/** A field's label, option or placeholder. A short one (Up, above, any, Release) is looked up as a form's first: a plain entry reaches every pane. */
export const fieldText = (text: string): string => tc("form:", text);

/** A form in the modal: the command bar's workflow route, owned by the modal now. */
export type FormRoute = CommandBarWorkflowRoute & {
  titleParams?: Record<string, string | number>;
  /** The fields of a third-party plugin's own wizard, drawn as the plugin wrote them. Set only for its templates, empty when it has no wizard. */
  externalWizardFields?: readonly string[];
  requiredFieldId?: string;
};

export function displayFormField(route: FormRoute, field: CommandBarWorkflowField): CommandBarWorkflowField {
  const description = getWorkflowFieldDescription(field) ?? undefined;
  const externalFields = getLanguage() === "zh-CN" ? route.externalWizardFields : undefined;
  if (externalFields?.includes(field.id)) {
    return { ...field, description };
  }
  const text = {
    label: fieldText(field.label),
    description: description && (field.descriptionParams
      ? tf(description, field.descriptionParams)
      : translatedUiError(description)),
    // A generated ticker prompt uses the focused symbol as its placeholder.
    placeholder: externalFields && field.id === "ticker" ? field.placeholder : field.placeholder && fieldText(field.placeholder),
  };
  if (!("options" in field)) return { ...field, ...text };
  return {
    ...field,
    ...text,
    options: field.options.map((option) => {
      if (option.displayLabel) return { ...option, label: option.displayLabel() };
      return {
        ...option,
        label: fieldText(option.label),
        description: option.description && fieldText(option.description),
      };
    }),
  };
}

/** Derive the visible copy from the original route on each language change. */
export function displayFormRoute(route: FormRoute): FormRoute {
  const fields = route.fields.map((field) => displayFormField(route, field));
  const opened = route.workflowId === "builtin:add-portfolio" && readOpenedListingTicker(route.payloadMeta);
  const listingTitle = opened ? collectionAddTitle("portfolio", opened, readOpenedListingChoice(route.payloadMeta)) : undefined;
  const missing = route.requiredFieldId && fields.find((field) => field.id === route.requiredFieldId);
  const literal = getLanguage() === "zh-CN" && route.externalWizardFields !== undefined;
  const pendingLabel = route.pendingLabel ?? (route.payload.kind === "pane-template"
    ? zhOnlyTemplate("Creating {name}...", { name: literal ? route.title : commandWords(route.title) })
    : undefined);
  return {
    ...route,
    error: missing ? tf("{label} is required.", { label: missing.label }) : route.error && translatedUiError(route.error),
    title: listingTitle ?? (literal ? route.title : route.titleParams ? tf(route.title, route.titleParams) : t(route.title)),
    subtitle: literal || !route.subtitle ? route.subtitle : t(route.subtitle),
    description: literal ? route.description : route.description?.map((line) => t(line)),
    fields,
    pendingLabel,
  };
}

/**
 * Where a submit can take the form instead of closing it, in the same dialog:
 * the step replaces the fields until the submit moves on, and Cancel or Esc
 * closes the form. Its body owns every key but Esc.
 */
export interface FormStep {
  kind: "custom";
  /** A new id mounts the body afresh. */
  id: string;
  title: string;
  subtitle?: string;
  /** Desktop and web: keys the step takes besides Esc, beside its Cancel button. */
  hints?: DialogKeyHint[];
  render(context: FormStepContext): ReactNode;
}

export interface FormStepContext {
  /** Terminal rows the body may fill, between the title and the Cancel button. */
  bodyRows: number;
  /** Terminal columns inside the frame. */
  contentWidth: number;
}

/** Where the keyboard is. */
export interface FormFocus {
  fieldId: string | null;
  onSubmit: boolean;
}

export function initialFormFocus(route: FormRoute): FormFocus {
  const fieldId = route.activeFieldId ?? getFirstVisibleFieldId(route.fields, route.values);
  return { fieldId, onSubmit: fieldId === null };
}

/** Writes one value. */
export function applyFormValue(route: FormRoute, fieldId: string, value: CommandBarFieldValue): FormRoute {
  const values = { ...route.values, [fieldId]: value };
  const changedField = route.fields.find((field) => field.id === fieldId);
  for (const key of keysClearedByChange(changedField?.clearOnChange, route.values[fieldId], value)) values[key] = "";
  let fields = route.fields;
  if (
    fieldId === "ticker"
    && typeof value === "string"
    && value !== route.values.ticker
    && (route.workflowId === "builtin:set-portfolio-position" || route.workflowId === "builtin:add-portfolio")
  ) {
    const nextLabel = positionQuantityLabel({ metadata: { ticker: value.trim().toUpperCase(), assetCategory: undefined } });
    if (fields.some((field) => field.id === "shares" && field.label !== nextLabel)) {
      fields = fields.map((field) => (field.id === "shares" ? { ...field, label: nextLabel } : field));
    }
  }
  const visible = getVisibleWorkflowFields(fields, values);
  const activeFieldId = route.activeFieldId && visible.some((field) => field.id === route.activeFieldId)
    ? route.activeFieldId
    : getFirstVisibleFieldId(fields, values);
  return { ...route, fields, values, activeFieldId, requiredFieldId: undefined, error: null };
}

/** The stops of the focus ring: every visible field, then the primary button. */
function focusStops(route: FormRoute): Array<string | null> {
  return [...getVisibleWorkflowFields(route.fields, route.values).map((field) => field.id), null];
}

function stopIndex(route: FormRoute, focus: FormFocus): number {
  const stops = focusStops(route);
  if (focus.onSubmit) return stops.length - 1;
  return Math.max(0, stops.indexOf(focus.fieldId));
}

function focusAt(route: FormRoute, index: number): FormFocus {
  const stop = focusStops(route)[index] ?? null;
  return stop === null
    ? { fieldId: route.activeFieldId, onSubmit: true }
    : { fieldId: stop, onSubmit: false };
}

/** Tab wraps around the ring; the arrows stop at either end. */
export function moveFormFocus(route: FormRoute, focus: FormFocus, delta: number, wrap: boolean): FormFocus {
  const count = focusStops(route).length;
  const index = stopIndex(route, focus) + delta;
  if (wrap) return focusAt(route, ((index % count) + count) % count);
  return focusAt(route, Math.max(0, Math.min(count - 1, index)));
}

/** After a picker applied a value: the next visible field, or the button after the last. */
export function focusAfterField(route: FormRoute, fieldId: string): FormFocus {
  const stops = focusStops(route);
  const index = stops.indexOf(fieldId);
  return focusAt(route, index < 0 ? stops.length - 1 : index + 1);
}

export function isLastVisibleField(route: FormRoute, fieldId: string): boolean {
  return getVisibleWorkflowFields(route.fields, route.values).at(-1)?.id === fieldId;
}

export const FORM_TEXTAREA_ROWS = 6;

/** Text up to where the terminal's word wrap can break a line: after a space or punctuation, never inside a run of Chinese. */
const WRAP_RUN = /[^\s!()\-,./:;?[\]{}、。，：！？]*[\s!()\-,./:;?[\]{}、。，：！？]?/gu;

/** Rows a hint takes. A run that does not fit moves to the next line whole, so Chinese takes more rows than its width alone. */
function wrappedRows(text: string, width: number): number {
  const columns = Math.max(1, width);
  let rows = 0;
  for (const line of text.split("\n")) {
    rows += 1;
    let used = 0;
    for (const run of line.match(WRAP_RUN) ?? []) {
      const pieces = splitLongTextSegmentByDisplayWidth(run, columns);
      if (used > 0 && used + displayWidth(run) > columns) {
        rows += 1;
        used = 0;
      }
      rows += pieces.length - 1;
      used = (pieces.length > 1 ? 0 : used) + displayWidth(pieces.at(-1)!);
    }
  }
  return Math.max(rows, wrapTextLines(text, columns).length);
}

/**
 * Terminal rows of the scrolling body, drawn the way the body draws it: the description lines and a
 * spacer, then per field a label, the control, its wrapped description and a gap.
 */
export function formBodyRows(route: FormRoute, width: number): number {
  let rows = 0;
  for (const line of route.description ?? []) rows += wrappedRows(line, width);
  if ((route.description?.length ?? 0) > 0) rows += 1;
  const visible = getVisibleWorkflowFields(route.fields, route.values);
  visible.forEach((field, index) => {
    const description = field.description;
    rows += 1
      + (field.type === "textarea" ? FORM_TEXTAREA_ROWS : 1)
      + (description ? wrappedRows(description, width) : 0)
      + (index === visible.length - 1 ? 0 : 1);
  });
  return rows;
}
