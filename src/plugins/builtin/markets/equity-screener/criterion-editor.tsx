import { useAppLanguage } from "../../../../i18n/react";
import { screenText } from "./labels";
import { tf } from "../../../../i18n";
import { displayWidth } from "../../../../utils/format";
import { useMemo, useRef, useState } from "react";
import {
  LETTER_GRADE_FIELDS,
  MEMBERSHIP_FIELDS,
  type NumericField,
  type ScreenCriterion,
  type ScreenFieldDefinition,
  type ScreenOperator,
  type ScreenPayload,
} from "../../../../api-client/equity-screener";
import {
  Button,
  MultiSelectDialogButton,
  Notice,
  SelectButton,
  TextField,
  type SelectControl,
} from "../../../../components";
import type { MultiSelectOption } from "../../../../components/ui/multi-select";
import { useShortcut } from "../../../../public/react";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, useUiCapabilities } from "../../../../ui";
import {
  criterionInputText,
  criterionValueHint,
  criterionValueLabel,
  parseCriterion,
  typedListName,
} from "./model";
import {
  buildCurrencyOptions,
  buildExchangeOptions,
  buildIndustryOptions,
  buildSectorOptions,
  COMPOSITE_SCORE_OPTIONS,
  defaultOperatorForField,
  GRADE_LETTER_OPTIONS,
  groupedFieldOptions,
  MEMBERSHIP_OPTIONS,
  quickPresetsForField,
} from "./screen-filters";

const OPERATOR_LABELS: Record<ScreenOperator, string> = {
  gte: "At least (>=)",
  lte: "At most (<=)",
  gt: "Above (>)",
  lt: "Below (<)",
  eq: "Equals (=)",
  between: "Between",
  in: "One of",
  present: "Available",
  missing: "Unavailable",
};

const PICKER_CATEGORY_FIELDS = new Set<string>(["exchange", "sector", "industry", "currency"]);
const LETTER_GRADE_SET = new Set<string>(LETTER_GRADE_FIELDS);
const MEMBERSHIP_SET = new Set<string>(MEMBERSHIP_FIELDS);

function initialSelectedValues(criterion: ScreenCriterion | null): string[] {
  if (!criterion || criterion.op !== "in" || !("value" in criterion) || !Array.isArray(criterion.value)) {
    return [];
  }
  return criterion.value.map((entry) => String(entry));
}

function initialRangeParts(criterion: ScreenCriterion | null): [string, string] {
  if (!criterion || criterion.op !== "between" || !("value" in criterion) || !Array.isArray(criterion.value)) {
    return ["", ""];
  }
  const formatted = criterionInputText(criterion).split(",").map((part) => part.trim());
  return [formatted[0] ?? "", formatted[1] ?? ""];
}

function defaultDiscreteValue(fieldId: string): string {
  if (MEMBERSHIP_SET.has(fieldId)) return "1";
  if (LETTER_GRADE_SET.has(fieldId)) return "B+";
  if (fieldId === "gradeComposite") return "3.5";
  return "";
}

export function CriterionEditor({
  fields,
  value,
  universe,
  watchlistNames = [],
  onSave,
  onCancel,
  onDelete,
  focused,
  width,
  inline = false,
  readWatchlist,
}: {
  fields: ScreenFieldDefinition[];
  value: ScreenCriterion | null;
  universe?: Pick<ScreenPayload["universe"], "exchanges" | "sectors" | "currencies"> | null;
  watchlistNames?: readonly string[];
  /** One name typed for the symbol field, read as that watchlist's symbols with the note saying so, or null. */
  readWatchlist?: (typed: string) => { symbols: readonly string[]; note: string } | null;
  /** `note` says how a watchlist's name was read, as `fn EQS` says it. */
  onSave: (criterion: ScreenCriterion, note: string | null) => void;
  onCancel: () => void;
  onDelete?: () => void;
  focused: boolean;
  width: number;
  inline?: boolean;
}) {
  const colors = useThemeColors();
  const isDesktopWeb = useUiCapabilities().nativePaneChrome === true;

  const language = useAppLanguage();
  const defaultField =
    (value ? fields.find((row) => row.id === value.field) : null) ??
    fields.find((row) => row.id === "trailingPE") ??
    fields.find((row) => row.kind === "number") ??
    fields[0]!;

  const [fieldId, setFieldId] = useState(defaultField.id);
  const field = fields.find((row) => row.id === fieldId) ?? defaultField;

  const fieldLabel = screenText(field.label);
  const fieldName = fieldLabel === field.label ? field.label.toLowerCase() : fieldLabel;
  const [operator, setOperator] = useState<ScreenOperator>(
    value?.op ?? defaultOperatorForField(field),
  );
  const [selectedValues, setSelectedValues] = useState<string[]>(() => initialSelectedValues(value));
  const [text, setText] = useState<string>(() => {
    if (value) return criterionInputText(value);
    return defaultDiscreteValue(field.id);
  });
  const [initialMin, initialMax] = initialRangeParts(value);
  const [minText, setMinText] = useState<string>(() =>
    value?.op === "between" ? initialMin : LETTER_GRADE_SET.has(field.id) ? "B" : "",
  );
  const [maxText, setMaxText] = useState<string>(() =>
    value?.op === "between" ? initialMax : LETTER_GRADE_SET.has(field.id) ? "A+" : "",
  );
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(value ? "value" : "field");

  const fieldControl = useRef<SelectControl>(null);
  const operatorControl = useRef<SelectControl>(null);

  const groupedFields = useMemo(() => groupedFieldOptions(fields), [fields, language]);

  const categoryOptions = useMemo<MultiSelectOption[]>(() => {
    if (field.id === "exchange") return buildExchangeOptions(universe?.exchanges);
    if (field.id === "sector") return buildSectorOptions(universe?.sectors);
    if (field.id === "industry") return buildIndustryOptions();
    if (field.id === "currency") return buildCurrencyOptions(universe?.currencies);
    return [];
  }, [language, field.id, universe?.currencies, universe?.exchanges, universe?.sectors]);

  const isPickerCategory = PICKER_CATEGORY_FIELDS.has(field.id) && operator === "in";
  const isMembershipEq = MEMBERSHIP_SET.has(field.id) && operator === "eq";
  const isLetterGrade = LETTER_GRADE_SET.has(field.id as NumericField) && !["present", "missing"].includes(operator);
  const isCompositeSelect = field.id === "gradeComposite" && ["gte", "lte", "gt", "lt", "eq"].includes(operator);
  const isBetweenNumeric = operator === "between" && !isLetterGrade;
  const presets = !["present", "missing", "between"].includes(operator) && !isPickerCategory && !isMembershipEq && !isLetterGrade && !isCompositeSelect
    ? quickPresetsForField(field.id)
    : [];

  const needsValue = !["present", "missing"].includes(operator);
  const ring = [
    "field",
    ...(field.operators.length > 1 ? ["operator"] : []),
    ...(needsValue ? (isBetweenNumeric ? ["min", "max"] : ["value"]) : []),
    "save",
    ...(onDelete ? ["delete"] : []),
    "cancel",
  ];

  // Clear/reset all value inputs cleanly whenever the user switches fields.
  const handleFieldChange = (nextId: string) => {
    const nextField = fields.find((row) => row.id === nextId);
    if (!nextField) return;
    const nextOp = defaultOperatorForField(nextField);
    setFieldId(nextField.id);
    setOperator(nextOp);
    setSelectedValues([]);
    setText(defaultDiscreteValue(nextField.id));
    setMinText(LETTER_GRADE_SET.has(nextField.id) ? "B" : "");
    setMaxText(LETTER_GRADE_SET.has(nextField.id) ? "A+" : "");
    setError(null);
    setActive(nextOp === "present" || nextOp === "missing" ? "save" : "value");
  };

  const handleOperatorChange = (nextOp: ScreenOperator) => {
    setOperator(nextOp);
    setError(null);
    if (nextOp === "between") {
      if (LETTER_GRADE_SET.has(field.id)) {
        if (!minText) setMinText("B");
        if (!maxText) setMaxText("A+");
      } else if (!minText && text.trim()) {
        const parts = text.split(",").map((part) => part.trim()).filter(Boolean);
        setMinText(parts[0] ?? "");
        setMaxText(parts[1] ?? "");
      }
    } else if (["gte", "lte", "gt", "lt", "eq"].includes(nextOp) && !text.trim()) {
      const seed = defaultDiscreteValue(field.id) || minText;
      if (seed) setText(seed);
    }
  };

  // A watchlist's name typed for the symbol list: what it reads as, before Save.
  const listName = typedListName(field.id, operator, text);
  const watchlistRead = listName ? readWatchlist?.(listName) ?? null : null;

  const buildSubmissionText = (): string => {
    if (operator === "present" || operator === "missing") return "";
    if (isPickerCategory) return selectedValues.join(", ");
    if (operator === "between") return `${minText.trim()}, ${maxText.trim()}`;
    return text;
  };

  const save = () => {
    if (isPickerCategory && selectedValues.length === 0) {
      setError(tf("Select at least one {field}.", { field: fieldName }));
      return;
    }
    if (operator === "between" && (!minText.trim() || !maxText.trim())) {
      setError(screenText("Enter both a minimum and a maximum value."));
      return;
    }
    try {
      const submitted = buildSubmissionText();
      const parsed = parseCriterion(field, operator, submitted, readWatchlist);
      onSave(parsed, watchlistRead?.note ?? null);
    } catch (err) {
      setError(screenText(err instanceof Error ? err.message : "Invalid criterion."));
    }
  };

  useShortcut(
    (event) => {
      if (event.name === "tab") {
        event.preventDefault();
        event.stopPropagation();
        setActive((current) => ring[(ring.indexOf(current) + (event.shift ? -1 : 1) + ring.length) % ring.length]!);
      } else if (event.name === "escape") {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      } else if (
        ["enter", "return"].includes(event.name ?? "") &&
        !event.targetEditable
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (active === "field") fieldControl.current?.open();
        else if (active === "operator") operatorControl.current?.open();
        else if (active === "cancel") onCancel();
        else if (active === "delete" && onDelete) onDelete();
        else save();
      }
    },
    {
      enabled: focused,
      allowEditable: true,
      phase: "before",
      scope: "equity-screen-criterion",
    },
  );

  const compact = inline && !isDesktopWeb;
  const narrowWidth = Math.max(20, width - 4);
  // A select is as wide as what it says (its name, its value and the button's padding), up to the pane's width:
  // "Condition: At least (>=)" and "Field: Net revenue retention · Pro" whole.
  const fitted = (label: string, values: readonly (string | undefined)[], least: number) =>
    Math.min(narrowWidth, Math.max(least, ...values.map((value) => displayWidth(`${screenText(label)}: ${value ?? ""}`) + 2)));
  const controlRowDirection = isDesktopWeb && inline ? "row" : "column";

  const renderValueControl = () => {
    if (!needsValue) return null;

    if (isPickerCategory) {
      return (
        <Box flexDirection="column" gap={1}>
          <MultiSelectDialogButton
            label={fieldLabel}
            title={tf("Select {field}", { field: fieldName })}
            options={categoryOptions}
            selectedValues={selectedValues}
            emptyLabel={tf("Choose {field}…", { field: fieldName })}
            searchable
            onChange={(next) => {
              setSelectedValues(next);
              setError(null);
            }}
          />
          {selectedValues.length > 0 ? (
            <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={isDesktopWeb ? 1 : 0}>
              {selectedValues.slice(0, 8).map((val) => (
                <Button
                  key={val}
                  label={`${categoryOptions.find((option) => option.value === val)?.label ?? val} ×`}
                  variant="ghost"
                  compact
                  onPress={() => setSelectedValues((prev) => prev.filter((item) => item !== val))}
                />
              ))}
              {selectedValues.length > 8 ? (
                <Text fg={colors.textDim}>{tf("+{count} more", { count: selectedValues.length - 8 })}</Text>
              ) : null}
            </Box>
          ) : null}
        </Box>
      );
    }

    if (isMembershipEq) {
      return (
        <SelectButton
          label={screenText("Status")}
          emphasized={focused && active === "value"}
          value={text === "0" ? "0" : "1"}
          options={MEMBERSHIP_OPTIONS.map((option) => ({ ...option, label: screenText(option.label) }))}
          variant="field"
          width={Math.min(26, narrowWidth)}
          onFocus={() => setActive("value")}
          onChange={(next) => {
            setText(next);
            setError(null);
          }}
        />
      );
    }

    if (isLetterGrade) {
      if (operator === "between") {
        return (
          <Box flexDirection="row" gap={1} alignItems="center">
            <SelectButton
              label={screenText("From")}
              emphasized={focused && active === "min"}
              value={minText || "B"}
              options={GRADE_LETTER_OPTIONS}
              variant="field"
              width={14}
              onFocus={() => setActive("min")}
              onChange={(next) => {
                setMinText(next);
                setError(null);
              }}
            />
            <SelectButton
              label={screenText("To")}
              emphasized={focused && active === "max"}
              value={maxText || "A+"}
              options={GRADE_LETTER_OPTIONS}
              variant="field"
              width={14}
              onFocus={() => setActive("max")}
              onChange={(next) => {
                setMaxText(next);
                setError(null);
              }}
            />
          </Box>
        );
      }
      return (
        <SelectButton
          label={screenText("Grade")}
          emphasized={focused && active === "value"}
          value={GRADE_LETTER_OPTIONS.some((o) => o.value === text) ? text : "B+"}
          options={GRADE_LETTER_OPTIONS}
          variant="field"
          width={18}
          onFocus={() => setActive("value")}
          onChange={(next) => {
            setText(next);
            setError(null);
          }}
        />
      );
    }

    if (isCompositeSelect) {
      const selectedComposite = COMPOSITE_SCORE_OPTIONS.some((o) => o.value === text)
        ? text
        : "3.5";
      return (
        <SelectButton
          label={screenText("Score")}
          emphasized={focused && active === "value"}
          value={selectedComposite}
          options={COMPOSITE_SCORE_OPTIONS.map((option) => ({ ...option, label: screenText(option.label) }))}
          variant="field"
          width={Math.min(26, narrowWidth)}
          onFocus={() => setActive("value")}
          onChange={(next) => {
            setText(next);
            setError(null);
          }}
        />
      );
    }

    if (isBetweenNumeric) {
      return (
        <Box flexDirection="row" gap={1} alignItems="center">
          <TextField
            label={`${screenText("Min")}${field.unit ? ` (${screenText(field.unit)})` : ""}`}
            value={minText}
            onChange={(next) => {
              setMinText(next);
              setError(null);
            }}
            placeholder={screenText("min")}
            width={Math.min(18, Math.floor(narrowWidth / 2) - 1)}
            focused={focused && active === "min"}
            onMouseDown={() => setActive("min")}
            onSubmit={() => setActive("max")}
          />
          <TextField
            label={`${screenText("Max")}${field.unit ? ` (${screenText(field.unit)})` : ""}`}
            value={maxText}
            onChange={(next) => {
              setMaxText(next);
              setError(null);
            }}
            placeholder={screenText("max")}
            width={Math.min(18, Math.floor(narrowWidth / 2) - 1)}
            focused={focused && active === "max"}
            onMouseDown={() => setActive("max")}
            onSubmit={save}
          />
        </Box>
      );
    }

    return (
      <Box flexDirection="column" gap={compact ? 0 : 1}>
        <TextField
          label={criterionValueLabel(field, screenText)}
          value={text}
          onChange={(next) => {
            setText(next);
            setError(null);
          }}
          placeholder={screenText(criterionValueHint(field, operator))}
          width={Math.min(34, narrowWidth)}
          focused={focused && active === "value"}
          onMouseDown={() => setActive("value")}
          onSubmit={save}
        />
        {/* The terminal's choices carry their own blank either side (the chosen one's as brackets), so they need no gap. */}
        {presets.length > 0 ? (
          <Box flexDirection="row" flexWrap="wrap" columnGap={isDesktopWeb ? 1 : 0} rowGap={isDesktopWeb ? 1 : 0} alignItems="center">
            <Text fg={colors.textDim}>{screenText("Quick:")}</Text>
            {presets.map((preset) => (
              <Button
                key={preset.value}
                label={preset.label}
                variant={text.trim().toLowerCase() === preset.value.toLowerCase() ? "primary" : "ghost"}
                selected={text.trim().toLowerCase() === preset.value.toLowerCase()}
                compact
                onPress={() => {
                  setText(preset.value);
                  setError(null);
                }}
              />
            ))}
          </Box>
        ) : null}
        {field.id === "symbol" && watchlistNames.length > 0 ? (
          <Box flexDirection="row" flexWrap="wrap" columnGap={isDesktopWeb ? 1 : 0} rowGap={isDesktopWeb ? 1 : 0} alignItems="center">
            <Text fg={colors.textDim}>{screenText("Watchlists:")}</Text>
            {watchlistNames.slice(0, 6).map((list) => (
              <Button
                key={list}
                label={list}
                variant={text.trim().toLowerCase() === list.toLowerCase() ? "primary" : "ghost"}
                selected={text.trim().toLowerCase() === list.toLowerCase()}
                compact
                onPress={() => {
                  setText(list);
                  setError(null);
                }}
              />
            ))}
          </Box>
        ) : null}
      </Box>
    );
  };

  return (
    <Box
      paddingX={1}
      paddingY={compact ? 0 : 1}
      flexShrink={compact ? 0 : 1}
      flexDirection="column"
      gap={compact ? 0 : 1}
      backgroundColor={inline ? colors.panel : undefined}
      border={inline}
      borderColor={inline ? colors.border : undefined}
    >
      <Box
        flexDirection={controlRowDirection}
        gap={compact ? 0 : 1}
        alignItems={controlRowDirection === "row" ? "flex-start" : undefined}
        style={isDesktopWeb && inline ? { flexWrap: "wrap" } : undefined}
      >
        <SelectButton
          label={screenText("Field")}
          emphasized={focused && active === "field"}
          value={fieldId}
          options={groupedFields}
          variant="field"
          width={fitted("Field", [groupedFields.find((option) => option.value === fieldId)?.label], 34)}
          onFocus={() => setActive("field")}
          controlRef={fieldControl}
          onChange={handleFieldChange}
        />
        {field.operators.length > 1 ? (
          <SelectButton
            label={screenText("Condition")}
            emphasized={focused && active === "operator"}
            value={operator}
            options={field.operators.map((op) => ({
              value: op,
              label: screenText(OPERATOR_LABELS[op]),
            }))}
            variant="field"
            width={fitted("Condition", field.operators.map((op) => screenText(OPERATOR_LABELS[op])), 22)}
            onChange={handleOperatorChange}
            onFocus={() => setActive("operator")}
            controlRef={operatorControl}
          />
        ) : null}
        {renderValueControl()}
      </Box>

      {field.description ? (
        <Text fg={colors.textDim} wrapText>
          {screenText(field.description)}
        </Text>
      ) : null}

      {error ? (
        <Notice tone="negative">{error}</Notice>
      ) : watchlistRead ? (
        <Notice tone="muted">{watchlistRead.note}</Notice>
      ) : null}

      <Box flexDirection="row" gap={1} alignItems="center">
        <Button
          label={screenText(value ? "Update filter" : "Add filter")}
          variant="primary"
          active={focused && active === "save"}
          onPress={save}
        />
        {onDelete ? (
          <Button
            label={screenText("Remove")}
            variant="secondary"
            active={focused && active === "delete"}
            onPress={onDelete}
          />
        ) : null}
        <Button
          label={screenText("Cancel")}
          variant="ghost"
          active={focused && active === "cancel"}
          onPress={onCancel}
        />
      </Box>
    </Box>
  );
}
