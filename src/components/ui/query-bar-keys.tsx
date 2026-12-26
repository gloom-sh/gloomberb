import { useId, useRef } from "react";
import { displayOption } from "./option-display";
import { useAppLanguage } from "../../i18n/react";
import { t } from "../../i18n";
import { useShortcut } from "../../react/input";
import type { ContextMenuItem } from "../../types/context-menu";
import { useOptionalDialog, type AlertContext } from "../../ui/dialog";
import { usePaneMenuItems } from "../layout/pane/footer";
import { useChartViewReset } from "../chart/core/view-reset";
import { choiceDialog } from "./choice-dialog";
import { logFailure } from "../../utils/log-failure";
import { MultiSelectDialogContent } from "./multi-select/dialog";
import type { QueryBarFilter, QueryBarSearch, QueryBarView } from "./query-bar";
import type { SelectButtonOption } from "./select-button";

/**
 * The keyboard side of a QueryBar, for every pane that has one: `/` focuses the
 * search, and each filter, the view and "clear" are entries in the pane menu,
 * so no chip, toggle or view strip needs a mouse.
 */
export function useQueryBarKeys({
  search,
  filters,
  view,
  narrowingCount,
  resetAll,
  focusSearch,
}: {
  search?: QueryBarSearch;
  filters: QueryBarFilter[];
  view?: QueryBarView<any>;
  narrowingCount: number;
  resetAll: () => void;
  focusSearch: () => void;
}) {
  const language = useAppLanguage();
  const dialog = useOptionalDialog();
  const resetChartView = useChartViewReset();
  const registrationId = `query-bar:${useId()}`;
  const latest = useRef({ filters, view, resetAll, focusSearch, resetChartView });
  latest.current = { filters, view, resetAll, focusSearch, resetChartView };

  // A pane that binds "/" itself keeps it; this covers every other search.
  useShortcut((event) => {
    if (event.defaultPrevented || event.name !== "/" || event.ctrl || event.meta || event.alt) return;
    event.preventDefault();
    event.stopPropagation();
    latest.current.focusSearch();
  }, { phase: "after", enabled: !!search && search.focused && !search.active });

  /** `reselect` runs when the option already selected is chosen again. */
  const choose = async (
    title: string,
    options: readonly SelectButtonOption[],
    current: string,
    apply: (value: string) => void,
    reselect?: () => void,
  ) => {
    if (!dialog) return;
    const value = await choiceDialog(dialog, {
      title,
      selectedChoiceId: current,
      choices: options.map((option) => ({
        id: option.value,
        label: option.label,
        translate: option.translate ?? false,
        displayLabel: option.displayLabel,
        displayDescription: option.displayDescription,
        keywords: option.keywords,
        group: option.group,
        description: option.description,
        disabled: option.disabled,
        color: option.color,
      })),
      logSource: "ui.query-bar-keys",
      logMessage: "Choose filter option failed",
    });
    if (value && value !== current) apply(value);
    else if (value && reselect) reselect();
  };

  const signature = [
    search ? `search:${search.focused}` : "",
    ...filters.map((filter) => {
      if (filter.kind === "toggle") return `${filter.id}:${filter.value}`;
      if (filter.kind === "multi") return `${filter.id}:${filter.values.join(",")}`;
      if (filter.kind === "text") return `${filter.id}:${filter.value}`;
      // The label too: a choice named from loaded data (a company's own value) changes while the value stays.
      const current = filter.options.find((option) => option.value === filter.value);
      return `${filter.id}:${String(filter.value)}:${current ? displayOption(current, language).label : ""}`;
    }),
    view ? `view:${String(view.value)}:${view.options.find((option) => option.value === view.value)?.displayLabel ?? ""}` : "",
    narrowingCount,
  ].join("|");

  /**
   * Opens a filter as its pane menu entry does: a toggle flips, a text field
   * takes the keyboard, a multi or select opens its choices. The bar's `+N`
   * opens the controls a narrow row leaves out the same way.
   */
  const openFilter = (filterId: string) => {
    const current = latest.current.filters.find((entry) => entry.id === filterId);
    if (!current) return;
    if (current.kind === "toggle") {
      current.onChange(!current.value);
    } else if (current.kind === "text") {
      // The field focuses itself once active; focusing it mid-keypress
      // would hand it the Enter that chose this item.
      current.onActiveChange(true);
    } else if (current.kind === "multi") {
      if (!dialog) return;
      void dialog.alert({
        closeOnClickOutside: true,
        content: (ctx: AlertContext) => (
          <MultiSelectDialogContent
            {...ctx}
            title={t(current.title ?? current.label)}
            options={[...current.options]}
            selectedValues={current.values}
            emptyLabel={current.emptyLabel}
            onChange={(values) => {
              const latestFilter = latest.current.filters.find((entry) => entry.id === filterId);
              if (latestFilter?.kind === "multi") latestFilter.onChange(values);
            }}
          />
        ),
      });
    } else {
      void choose(
        t(current.title ?? current.label),
        current.options,
        String(current.value),
        (value) => current.onChange(value),
        current.chartRange ? latest.current.resetChartView : undefined,
      );
    }
  };

  /** The bar's `+N`: one left-out filter opens at once; more ask which first. */
  const openFilters = (filterIds: readonly string[]) => {
    if (filterIds.length === 1) {
      openFilter(filterIds[0]!);
      return;
    }
    if (!dialog) return;
    const choices = latest.current.filters.filter((filter) => filterIds.includes(filter.id));
    void choiceDialog(dialog, {
      title: t("More filters"),
      choices: choices.map((filter) => ({ id: filter.id, label: queryBarFilterSummary(filter), translate: false })),
      logSource: "ui.query-bar-keys",
      logMessage: "Choose a filter left out of the bar failed",
    }).then((id) => { if (id) openFilter(id); }).catch(logFailure("ui.query-bar-keys", "Open a filter left out of the bar failed"));
  };

  usePaneMenuItems(registrationId, () => {
    const items: ContextMenuItem[] = [];
    if (search) {
      items.push({ id: "search", label: t("Search"), accelerator: "/", onSelect: () => latest.current.focusSearch() });
    }
    for (const filter of filters) {
      const id = `filter:${filter.id}`;
      const onSelect = () => openFilter(filter.id);
      if (filter.kind === "toggle") {
        items.push({ id, label: t(filter.label), checked: filter.value, onSelect });
      } else if (filter.kind === "text" || filter.kind === "multi") {
        items.push({ id, label: `${t(filter.label)}…`, onSelect });
      } else {
        items.push({ id, label: `${queryBarFilterSummary(filter)}…`, onSelect });
      }
    }
    if (view) {
      const current = view.options.find((option) => option.value === view.value);
      const currentLabel = current ? displayOption(current, language).label : String(view.value);
      items.push({
        id: "view",
        label: `${t("View")}: ${currentLabel}…`,
        onSelect: () => {
          const current = latest.current.view;
          if (current) {
            void choose(
              t("View"),
              current.options,
              String(current.value),
              (value) => current.onChange(value),
              current.chartRange ? latest.current.resetChartView : undefined,
            );
          }
        },
      });
    }
    if (narrowingCount > 0) {
      items.push({ id: "clear-filters", label: t("Clear Filters"), onSelect: () => latest.current.resetAll() });
    }
    return items;
  }, [dialog, signature, language]);

  return { openFilters };
}

/** A filter as its menu entry names it: `Delta: 0.30` for a choice, its label for the rest. */
export function queryBarFilterSummary(filter: QueryBarFilter): string {
  if (filter.kind === "toggle" || filter.kind === "text" || filter.kind === "multi") return t(filter.label);
  const current = filter.options.find((option) => option.value === filter.value);
  const label = current ? displayOption(current).label : String(filter.value);
  // A list in an order the filter does not offer has no value to name.
  return label ? `${t(filter.label)}: ${label}` : t(filter.label);
}
