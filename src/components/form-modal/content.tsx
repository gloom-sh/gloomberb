import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useKeybindings } from "../../app/keybindings";
import { apiClient } from "../../api-client";
import type { SignedInBroker } from "../../brokers/signed-in/client";
import { runBrokerSignIn, type BrokerSignInOutcome } from "../../brokers/signed-in/sign-in";
import { promptGloomSignIn } from "../../brokers/signed-in/sign-in-dialog";
import { extractBrokerWorkflowValues } from "../command-bar/workflow/broker";
import { useAlertWorkflowQuoteSync } from "../command-bar/workflow/alert";
import {
  coerceFieldString,
  coerceFieldValues,
  getVisibleWorkflowFields,
  getWorkflowSubmitLabel,
  isWorkflowTextField,
} from "../command-bar/workflow/fields";
import {
  submitCommandBarWorkflow,
  validateRequiredWorkflowFields,
  type WorkflowSuccessDisposition,
} from "../command-bar/workflow/submit";
import { buildTickerListingPicker } from "../command-bar/workflow/ticker-listing-picker";
import type {
  CommandBarFieldValue,
  CommandBarWorkflowField,
} from "../command-bar/workflow/types";
import {
  commandBarListStep,
  isPlainTab,
  isWorkflowSubmitShortcut,
} from "../command-bar/keyboard-handlers";
import { MultiSelectFieldDialog, TuiSelectFieldDialog } from "../pane-settings-dialog/field-dialogs";
import { t } from "../../i18n";
import { useAppLanguage } from "../../i18n/react";
import { useViewport, type KeyEventLike } from "../../react/input";
import { useRemoteUiNode } from "../../remote/semantic-tree";
import { useThemeColors } from "../../theme/theme-context";
import {
  Box,
  ScrollBox,
  Text,
  useNativeRenderer,
  useUiCapabilities,
  type BoxRenderable,
  type ScrollBoxRenderable,
} from "../../ui";
import { useDialog, useDialogKeyboard, type AlertContext } from "../../ui/dialog";
import { useDialogIsTopmost } from "../../ui/dialog-context";
import { errorMessage } from "../../utils/errors";
import { localizedUiError } from "../../utils/ui-error-text";
import { wrapTextLines } from "../../utils/text-wrap";
import type { PaneSettingField } from "../../types/plugin";
import { Button } from "../ui/button";
import { choiceDialog } from "../ui/choice-dialog";
import { DialogActions } from "../ui/dialog-actions";
import { DialogFrame } from "../ui/frame";
import { Spinner } from "../ui/loading";
import { revealInScrollBox } from "../ui/reveal-in-scroll-box";
import { openSelectField, type SelectFieldHandle } from "../ui/select-field";
import { brokerConnectStep } from "./broker-step";
import { createFormCollectionActions, type FormModalDeps } from "./deps";
import { FormFieldRow } from "./field-row";
import {
  applyFormValue,
  displayFormField,
  displayFormRoute,
  focusAfterField,
  formBodyRows,
  initialFormFocus,
  isLastVisibleField,
  moveFormFocus,
  type FormFocus,
  type FormRoute,
  type FormStep,
} from "./model";

/** Handed to the form by its host: the app at the moment it is asked, and a way to close it. */
export interface FormModalRuntime {
  getDeps(): FormModalDeps;
  /** The host's handle on the open form, so the command bar opening over it can close it. */
  bindDismiss(dismiss: (() => void) | null): void;
}

/** Terminal rows the dialog spends around the body: border, padding, title and its spacer, spacer and buttons. */
const TERMINAL_CHROME_ROWS = 2 + 2 + 2 + 2;
/** Border and padding the terminal dialog host draws around the content. */
export const TERMINAL_DIALOG_INSET = 6;
/** The desktop dialog's own cap (`.gloom-dialog`, 48px short of the window) less its border. */
const DESKTOP_MODAL_MAX_HEIGHT = "calc(100vh - 50px)";

function isCommit(event: KeyEventLike): boolean {
  return event.name === "return" || event.name === "enter";
}

function isSpace(event: KeyEventLike): boolean {
  return event.name === "space" || event.sequence === " ";
}

function consume(event: KeyEventLike): void {
  event.preventDefault();
  event.stopPropagation();
}

/** The stacked picker remains mounted when the app language changes. */
function FormPicker({ route, field, onApply, ...context }: AlertContext & {
  route: FormRoute;
  field: CommandBarWorkflowField;
  onApply: (value: string | string[]) => Promise<void>;
}) {
  useAppLanguage();
  const shown = displayFormField(route, field);
  const value = route.values[field.id];
  if (shown.type === "select") {
    const picker = { key: field.id, label: shown.label, type: shown.type, options: shown.options };
    return (
      <TuiSelectFieldDialog
        {...context}
        translate={false}
        field={picker}
        currentValue={coerceFieldString(value)}
        onApply={onApply}
      />
    );
  }
  if (shown.type !== "multi-select" && shown.type !== "ordered-multi-select") return null;
  return (
    <MultiSelectFieldDialog
      {...context}
      translate={false}
      field={{ key: field.id, label: shown.label, type: shown.type, options: shown.options } as Extract<PaneSettingField, { type: "multi-select" | "ordered-multi-select" }>}
      currentValue={coerceFieldValues(value)}
      onApply={onApply}
    />
  );
}

/** The form as remote control reads it: every field, shown or not, with its raw value. */
function formRemoteMetadata(route: FormRoute, step: FormStep | null): Record<string, unknown> {
  if (step) {
    return { scope: "form", kind: "custom", title: step.title, fields: [], error: null, pending: false, submitLabel: null };
  }
  const visible = new Set(getVisibleWorkflowFields(route.fields, route.values).map((field) => field.id));
  return {
    scope: "form",
    kind: "form",
    title: route.title,
    fields: route.fields.map((field) => ({
      id: field.id,
      label: field.label,
      type: field.type,
      required: field.required === true,
      visible: visible.has(field.id),
      value: route.values[field.id] ?? null,
      ...("options" in field ? { options: field.options.map((option) => ({ value: option.value, label: option.label })) } : {}),
    })),
    error: route.error || null,
    pending: route.pending,
    submitLabel: t(getWorkflowSubmitLabel(route)),
  };
}

/** A remote value checked against the field, the way a person could have set it. */
function remoteFieldValue(field: CommandBarWorkflowField, input: unknown): CommandBarFieldValue {
  const raw = input && typeof input === "object" && "value" in input ? (input as { value: unknown }).value : input;
  switch (field.type) {
    case "toggle":
      return raw === true || raw === "true";
    case "select": {
      const value = String(raw ?? "");
      if (!field.options.some((option) => option.value === value)) {
        throw new Error(`"${value}" is not an option for ${field.label}.`);
      }
      return value;
    }
    case "multi-select":
    case "ordered-multi-select": {
      const values = Array.isArray(raw) ? raw.map(String) : String(raw ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
      const unknown = values.find((value) => !field.options.some((option) => option.value === value));
      if (unknown) throw new Error(`"${unknown}" is not an option for ${field.label}.`);
      return values;
    }
    default:
      return String(raw ?? "");
  }
}

export function FormModalContent({
  dismiss,
  initialRoute,
  runtime,
  width,
}: AlertContext & {
  initialRoute: FormRoute;
  runtime: FormModalRuntime;
  /** Dialog width in cells, the frame included. */
  width: number;
}) {
  useAppLanguage();
  const colors = useThemeColors();
  const dialog = useDialog();
  const isTopmost = useDialogIsTopmost();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const viewport = useViewport();
  const nativeRenderer = useNativeRenderer();
  const rowIdPrefix = useId();
  const [route, setRouteState] = useState<FormRoute>(() => ({ ...initialRoute, pending: false, error: null }));
  const [onSubmitStop, setOnSubmitStop] = useState(() => initialFormFocus(initialRoute).onSubmit);
  const [textareaRevisions, setTextareaRevisions] = useState<Record<string, number>>({});
  const [focusRequest, setFocusRequest] = useState(0);
  const [step, setStep] = useState<FormStep | null>(null);
  // Keys can arrive faster than renders (a held key, a paste), so handlers read these.
  const routeRef = useRef(route);
  const onSubmitStopRef = useRef(onSubmitStop);
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const selectRefs = useRef(new Map<string, SelectFieldHandle>());
  // The broker connect step being shown, and how many have been.
  const endStepRef = useRef<((outcome: BrokerSignInOutcome) => void) | null>(null);
  const stepAttemptsRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Closing the form cancels the step: no profile is created.
      endStepRef.current?.("cancelled");
    };
  }, []);

  // In the commit that draws it, with the key handlers: the host holds keys off until then.
  useLayoutEffect(() => {
    runtime.bindDismiss(dismiss);
    return () => runtime.bindDismiss(null);
  }, [dismiss, runtime]);

  const updateRoute = useCallback((update: (current: FormRoute) => FormRoute) => {
    const next = update(routeRef.current);
    if (next === routeRef.current) return;
    routeRef.current = next;
    setRouteState(next);
  }, []);

  const setFocus = useCallback((focus: FormFocus) => {
    onSubmitStopRef.current = focus.onSubmit;
    setOnSubmitStop(focus.onSubmit);
    if (focus.fieldId !== null) {
      updateRoute((current) => current.activeFieldId === focus.fieldId ? current : { ...current, activeFieldId: focus.fieldId });
    }
  }, [updateRoute]);

  /** Focuses the active field's input again, even when the form's focus did not move. */
  const requestInputFocus = useCallback(() => {
    setFocusRequest((request) => request + 1);
  }, []);

  const focusField = useCallback((fieldId: string) => {
    setFocus({ fieldId, onSubmit: false });
    requestInputFocus();
  }, [requestInputFocus, setFocus]);

  const setValue = useCallback((fieldId: string, value: CommandBarFieldValue) => {
    updateRoute((current) => applyFormValue(current, fieldId, value));
  }, [updateRoute]);

  /** Shows one attempt at connecting the broker in place of the fields, until it ends. */
  const connectBrokerInForm = useCallback((broker: SignedInBroker, write: boolean) => (
    new Promise<BrokerSignInOutcome>((resolve) => {
      if (!mountedRef.current) {
        resolve("cancelled");
        return;
      }
      const end = (outcome: BrokerSignInOutcome) => {
        if (endStepRef.current !== end) return;
        endStepRef.current = null;
        if (mountedRef.current) setStep(null);
        resolve(outcome);
      };
      endStepRef.current = end;
      stepAttemptsRef.current += 1;
      setStep(brokerConnectStep(broker, write, stepAttemptsRef.current, end));
    })
  ), []);

  /**
   * Signs a broker in from the form: Gloom's sign-in stacked over it when needed, then the connect step
   * inside it, again after a session Gloom refused.
   */
  const signInBroker = useCallback((broker: SignedInBroker) => runBrokerSignIn(broker, undefined, {
    isSignedIn: () => apiClient.isSignedIn(),
    signInToGloom: async () => mountedRef.current && await promptGloomSignIn(dialog),
    connectBroker: connectBrokerInForm,
  }), [connectBrokerInForm, dialog]);

  // Effects that follow what is typed run here, with the values, and each
  // acts only in the form it belongs to, going by its workflow id.
  const { dataProvider, tickerRepository } = runtime.getDeps();
  const alertListingDeps = useMemo(() => ({ dataProvider, store: tickerRepository }), [dataProvider, tickerRepository]);
  useAlertWorkflowQuoteSync({
    listingDeps: alertListingDeps,
    route,
    updateRoute,
  });

  const submit = useCallback(async (routeToSubmit?: FormRoute): Promise<void> => {
    if (pendingRef.current) return;
    const current = routeToSubmit ?? routeRef.current;
    const visibleFields = getVisibleWorkflowFields(current.fields, current.values);
    const missing = validateRequiredWorkflowFields({
      externalWizardFields: current.externalWizardFields,
      fields: visibleFields,
      values: current.values,
      getFieldStringValue: (_field, value) => coerceFieldString(value),
    });
    if (missing) {
      // Straight to the empty field, which may be scrolled out of view.
      onSubmitStopRef.current = false;
      setOnSubmitStop(false);
      updateRoute((latest) => ({ ...latest, activeFieldId: missing.fieldId, error: missing.message }));
      // A click on the button took the focus, even when that field was already the active one.
      requestInputFocus();
      return;
    }

    pendingRef.current = true;
    updateRoute((latest) => ({ ...latest, pending: true, error: null }));
    const deps = runtime.getDeps();
    let notified = false;
    const notify = (body: string, options?: { type?: "info" | "success" | "error" }) => {
      notified = true;
      deps.pluginRegistry.notify({ body, ...options });
    };

    let disposition: WorkflowSuccessDisposition;
    try {
      disposition = await submitCommandBarWorkflow({
        activeLayoutIndex: deps.getState().config.activeLayoutIndex,
        collectionWorkflowActions: createFormCollectionActions(deps, notify, signInBroker, () => mountedRef.current),
        dispatch: deps.dispatch,
        extractBrokerWorkflowValues,
        getFieldStringValue: (_field, value) => coerceFieldString(value),
        notify,
        pluginRegistry: deps.pluginRegistry,
        route: current,
        visibleFields,
      });
    } catch (error) {
      pendingRef.current = false;
      if (!mountedRef.current) {
        // Closed while it ran: the inline error has nowhere to go.
        const message = errorMessage(error, t("Could not complete that action."));
        const body = current.externalWizardFields ? message : localizedUiError(message);
        deps.pluginRegistry.notify({ body, type: "error" });
        return;
      }
      const listingPicker = buildTickerListingPicker(current, error, (fieldId) => coerceFieldString(current.values[fieldId]));
      if (listingPicker) {
        updateRoute((latest) => ({ ...latest, pending: false, error: null }));
        const fieldId = listingPicker.fieldId;
        const choice = await choiceDialog(dialog, {
          title: listingPicker.title,
          choices: listingPicker.options.map((option) => ({ id: option.id, label: option.label })),
          logSource: "form-modal.content",
          logMessage: "Open listing picker failed",
        });
        // Resubmitted only once the picker is gone, so a second ambiguous
        // ticker opens its picker over the form, not over this one.
        if (!choice || !mountedRef.current) return;
        let next = routeRef.current;
        updateRoute((latest) => {
          next = applyFormValue(latest, fieldId, choice);
          return next;
        });
        void submit(next);
        return;
      }
      updateRoute((latest) => ({ ...latest, pending: false, error: errorMessage(error, t("Could not complete that action.")) }));
      return;
    }

    pendingRef.current = false;
    if (disposition === "stay") {
      // Backed out of Gloom's sign-in: the form is as it was. A cancelled
      // connect step closed the form, which has nothing left to show.
      if (mountedRef.current) updateRoute((latest) => ({ ...latest, pending: false }));
      return;
    }
    if (mountedRef.current) {
      dismiss();
    } else if (!notified && current.payload.kind !== "plugin-command") {
      // A plugin command reports its own outcome through its context, which
      // this form never sees; "Done." on top of that would say it twice.
      deps.pluginRegistry.notify({ body: t("Done."), type: "success" });
    }
  }, [dialog, dismiss, requestInputFocus, runtime, signInBroker, updateRoute]);

  const moveOn = useCallback((fieldId: string) => {
    setFocus(focusAfterField(routeRef.current, fieldId));
  }, [setFocus]);

  const submitOrMoveOn = useCallback((fieldId: string) => {
    if (isLastVisibleField(routeRef.current, fieldId)) void submit();
    else moveOn(fieldId);
  }, [moveOn, submit]);

  /** Enter on a select or a multi-select: its picker, stacked over the form in the terminal. */
  const openField = useCallback(async (fieldId: string) => {
    if (pendingRef.current) return;
    const current = routeRef.current;
    const field = current.fields.find((candidate) => candidate.id === fieldId);
    if (!field) return;
    if (field.type === "toggle") {
      setValue(field.id, current.values[field.id] !== true);
      return;
    }
    if (field.type === "select" && desktop) {
      openSelectField(selectRefs.current.get(field.id));
      return;
    }
    if (!("options" in field)) return;
    let applied = false;
    await dialog.alert({
      closeOnClickOutside: true,
      content: (context: AlertContext) => (
        <FormPicker
          {...context}
          route={current}
          field={field}
          onApply={async (value) => {
            applied = true;
            setValue(field.id, value);
          }}
        />
      ),
    });
    if (!mountedRef.current) return;
    if (applied) moveOn(field.id);
    // The picker held the keyboard: give it back to the form's field, or keys go to the panes under the form.
    requestInputFocus();
  }, [desktop, dialog, moveOn, requestInputFocus, setValue]);

  const modalWidth = Math.min(width, Math.max(1, viewport.width - 2));
  const contentWidth = Math.max(10, modalWidth - TERMINAL_DIALOG_INSET);
  const shown = displayFormRoute(route);
  const fieldRowsHeight = formBodyRows(shown, contentWidth);
  const errorLines = shown.error ? wrapTextLines(shown.error, contentWidth).length : 0;
  const statusRows = errorLines + (route.pending && shown.pendingLabel ? 1 : 0);
  const subtitleRows = shown.subtitle ? wrapTextLines(shown.subtitle, contentWidth).length : 0;
  const availableRows = viewport.height - 2 - TERMINAL_CHROME_ROWS - subtitleRows - (statusRows > 0 ? statusRows + 1 : 0);
  const bodyRows = Math.max(1, Math.min(fieldRowsHeight, availableRows));

  const scrollIntoView = useCallback((fieldId: string) => {
    const rowId = `${rowIdPrefix}${fieldId}`;
    // The row as laid out, measured rather than estimated: in the terminal the
    // scrollbar narrows the body by a column, so text wraps differently from
    // how it would fill the whole width.
    const row = desktop
      ? (globalThis as { document?: { getElementById(id: string): BoxRenderable | null } }).document?.getElementById(rowId)
      : scrollRef.current?.content?.findDescendantById?.(rowId);
    revealInScrollBox(scrollRef.current, row ?? null);
  }, [desktop, rowIdPrefix]);

  // A click focuses the nearest focusable renderable, a scrollbar included, and
  // a drag on one would leave the active field deaf to typing.
  const showsFields = step === null;
  useEffect(() => {
    const scrollBox = scrollRef.current;
    if (desktop || !showsFields || !scrollBox) return;
    for (const bar of [scrollBox.verticalScrollBar, scrollBox.horizontalScrollBar]) {
      if (bar) bar.focusable = false;
    }
  }, [desktop, showsFields]);

  // A body its fields fit shows no scrollbar. Left to the scroll box, a bar shown while the body was shorter
  // would stay: it takes the text a column, and a line as wide as the body wraps to a row more than it holds.
  const bodyFits = fieldRowsHeight <= availableRows;
  useLayoutEffect(() => {
    const bar = desktop || !showsFields ? null : scrollRef.current?.verticalScrollBar;
    if (!bar) return;
    if (bodyFits) bar.visible = false;
    else bar.resetVisibilityControl?.();
  }, [bodyFits, desktop, showsFields]);

  // After layout, so a field that dependsOn just revealed is measured, and
  // again when the body's height changes (an error line takes a row from it).
  useEffect(() => {
    const fieldId = route.activeFieldId;
    if (!fieldId || onSubmitStop) return;
    if (desktop) {
      const frame = setTimeout(() => scrollIntoView(fieldId), 0);
      return () => clearTimeout(frame);
    }
    // The terminal lays out as it draws, so the row is measured once a frame is drawn.
    const onFrame = () => {
      nativeRenderer.off("frame", onFrame);
      scrollIntoView(fieldId);
    };
    nativeRenderer.on("frame", onFrame);
    nativeRenderer.requestRender();
    return () => nativeRenderer.off("frame", onFrame);
  }, [bodyRows, desktop, nativeRenderer, onSubmitStop, route.activeFieldId, scrollIntoView]);

  const bindings = useKeybindings();
  useDialogKeyboard((event) => {
    // Esc belongs to the dialog host, which closes the form.
    if (event.name === "escape") return;
    // A desktop field acts on its own keys first (Enter moves on or submits)
    // and has already moved the focus this handler would read.
    if (event.defaultPrevented) return;
    const current = routeRef.current;
    if (current.pending) {
      consume(event);
      return;
    }
    const visibleFields = getVisibleWorkflowFields(current.fields, current.values);
    const onButton = onSubmitStopRef.current || visibleFields.length === 0;
    const activeField = onButton ? undefined : visibleFields.find((field) => field.id === current.activeFieldId) ?? visibleFields[0];
    const inTextarea = activeField?.type === "textarea";

    if (isWorkflowSubmitShortcut(event)) {
      consume(event);
      void submit();
      return;
    }
    if (isPlainTab(event)) {
      consume(event);
      setFocus(moveFormFocus(current, { fieldId: activeField?.id ?? null, onSubmit: onButton }, event.shift ? -1 : 1, true));
      return;
    }
    const delta = inTextarea ? 0 : commandBarListStep(event, bindings, {
      targetEditable: event.targetEditable === true || isWorkflowTextField(activeField),
      defaultArrows: !event.ctrl && !event.meta && !event.alt,
    });
    if (delta !== 0) {
      consume(event);
      setFocus(moveFormFocus(current, { fieldId: activeField?.id ?? null, onSubmit: onButton }, delta, false));
      return;
    }
    if (!desktop && (event.name === "pageup" || event.name === "pagedown")) {
      consume(event);
      const scrollBox = scrollRef.current;
      if (scrollBox) scrollBox.scrollTo(Math.max(0, scrollBox.scrollTop + (event.name === "pageup" ? -bodyRows : bodyRows)));
      return;
    }
    // A text field keeps every other key; Enter there goes through its own onSubmit.
    if (isWorkflowTextField(activeField)) return;

    event.stopPropagation();
    if (!isCommit(event) && !isSpace(event)) return;
    event.preventDefault();
    if (onButton) {
      void submit();
      return;
    }
    if (activeField) void openField(activeField.id);
  }, { allowEditable: true, enabled: step === null });

  // What remote control reads as app://form, and a way to cancel or send it.
  useRemoteUiNode({
    role: "form",
    label: step ? step.title : shown.title,
    actions: {
      cancel: dismiss,
      submit: step ? undefined : () => { void submit(); },
    },
    // Covered by a dialog stacked over it, such as the listing picker.
    getMetadata: () => ({ ...formRemoteMetadata(displayFormRoute(routeRef.current), step), covered: !isTopmost }),
  });

  if (step) {
    const stepSubtitleRows = step.subtitle ? wrapTextLines(step.subtitle, contentWidth).length : 0;
    const stepBody = (
      <Fragment key={step.id}>
        {step.render({
          bodyRows: Math.max(1, viewport.height - 2 - TERMINAL_CHROME_ROWS - stepSubtitleRows),
          contentWidth,
        })}
      </Fragment>
    );
    const cancel = (
      <Box flexDirection="row" justifyContent="flex-end">
        <Button label={t("Cancel")} variant="secondary" onPress={dismiss} />
      </Box>
    );
    if (desktop) {
      return (
        <Box width={width} maxWidth="calc(100vw - 72px)" maxHeight={DESKTOP_MODAL_MAX_HEIGHT} flexDirection="column">
          <DialogFrame title={step.title} subtitle={step.subtitle} onClose={dismiss} shrinkable>
            <ScrollBox scrollY style={{ overflowX: "hidden" }}>{stepBody}</ScrollBox>
            <Box style={{ marginTop: "var(--gloom-space-md)" }}>
              <DialogActions alignEnd hints={step.hints ? { keys: step.hints } : undefined}>
                <Button label={t("Cancel")} desktopShortcut="Esc" variant="secondary" onPress={dismiss} />
              </DialogActions>
            </Box>
          </DialogFrame>
        </Box>
      );
    }
    return (
      <DialogFrame title={step.title} subtitle={step.subtitle}>
        <Box flexDirection="column" width={contentWidth}>
          {stepBody}
          <Box height={1} />
          {cancel}
        </Box>
      </DialogFrame>
    );
  }

  const visibleFields = getVisibleWorkflowFields(shown.fields, route.values);
  const inputsFocusable = !route.pending && isTopmost;
  const fieldRows = visibleFields.map((field, index) => {
    const active = !onSubmitStop && field.id === route.activeFieldId;
    return (
      <FormFieldRow
        key={field.id}
        field={field}
        value={route.values[field.id]}
        active={active}
        inputFocused={active && inputsFocusable}
        focusRequest={active ? focusRequest : 0}
        pending={route.pending}
        desktop={desktop}
        isLast={index === visibleFields.length - 1}
        rowId={`${rowIdPrefix}${field.id}`}
        textareaRevision={textareaRevisions[field.id] ?? 0}
        onFocus={() => focusField(field.id)}
        onOpen={() => { void openField(field.id); }}
        onChange={(value) => setValue(field.id, value)}
        onSubmitField={() => submitOrMoveOn(field.id)}
        onPicked={() => moveOn(field.id)}
        onSelectRef={(handle) => {
          if (handle) selectRefs.current.set(field.id, handle);
          else selectRefs.current.delete(field.id);
        }}
        remote={{
          setValue: (input) => {
            setValue(field.id, remoteFieldValue(field, input));
            if (field.type === "textarea") {
              setTextareaRevisions((revisions) => ({ ...revisions, [field.id]: (revisions[field.id] ?? 0) + 1 }));
            }
          },
          submit: () => { void submit(); },
        }}
      />
    );
  });

  const descriptionLines = (shown.description ?? []).map((line, index) => (
    <Text key={`description:${index}`} fg={colors.textDim} wrapText>{line}</Text>
  ));
  const hasDescription = descriptionLines.length > 0;

  const status = (
    <>
      {shown.error && <Text fg={colors.negative} wrapText>{shown.error}</Text>}
      {route.pending && shown.pendingLabel && <Spinner label={shown.pendingLabel} />}
    </>
  );

  const buttons = (
    <Box flexDirection="row" gap={1} justifyContent="flex-end">
      <Button label={t("Cancel")} variant="secondary" onPress={dismiss} />
      <Button
        label={t(getWorkflowSubmitLabel(route))}
        variant="primary"
        active={onSubmitStop}
        disabled={route.pending}
        onPress={() => { void submit(); }}
      />
    </Box>
  );

  if (desktop) {
    // A click on the title, a description or a button moves the DOM focus out
    // of the field being typed into; the field takes it back.
    return (
      <Box
        width={width}
        maxWidth="calc(100vw - 72px)"
        maxHeight={DESKTOP_MODAL_MAX_HEIGHT}
        flexDirection="column"
        onMouseDown={requestInputFocus}
      >
        <DialogFrame title={shown.title} translateTitle={false} subtitle={shown.subtitle} onClose={dismiss} shrinkable>
          <ScrollBox ref={scrollRef} scrollY style={{ overflowX: "hidden", paddingRight: 4 }}>
            <Box flexDirection="column">
              {descriptionLines}
              {hasDescription && <Box style={{ height: 10 }} />}
              {fieldRows}
            </Box>
          </ScrollBox>
          {(shown.error || (route.pending && shown.pendingLabel)) && (
            <Box flexDirection="column" style={{ marginTop: 10 }}>{status}</Box>
          )}
          <Box style={{ marginTop: "var(--gloom-space-md)" }}>{buttons}</Box>
        </DialogFrame>
      </Box>
    );
  }

  return (
    <DialogFrame title={shown.title} translateTitle={false} subtitle={shown.subtitle}>
      <Box flexDirection="column" width={contentWidth}>
        {/* A click in the body must not take the focus from the field being typed into. */}
        <ScrollBox ref={scrollRef} height={bodyRows} scrollY focusable={false}>
          {descriptionLines}
          {hasDescription && <Box height={1} />}
          {fieldRows}
        </ScrollBox>
        {statusRows > 0 && (
          <>
            <Box height={1} />
            {status}
          </>
        )}
        <Box height={1} />
        {buttons}
      </Box>
    </DialogFrame>
  );
}
