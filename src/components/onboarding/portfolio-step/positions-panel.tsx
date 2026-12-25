import { useEffect, useRef, useState, type ComponentProps, type RefObject } from "react";
import { Box, Text, TextAttributes, useUiCapabilities, type InputRenderable } from "../../../ui";
import { useThemeColors } from "../../../theme/theme-context";
import { shownPriceColor } from "../../../theme/colors";
import { getLanguage, t, tf } from "../../../i18n";
import { formatMarketCostWithCurrency, formatMarketPrice, liveQuoteFormatOptions } from "../../../market-data/market/format";
import { heldCurrencyUnit } from "../../../utils/currency-units";
import { EXTENDED_SESSION_MARKS, getLatestPrintDisplay, getRegularSessionDisplay } from "../../../market-data/market/status";
import { regularSessionValuationTime } from "../../../market-data/quotes/regular-session-valuation";
import { formatReaderTime } from "../../../utils/utc-time";
import { displayWidth, formatPercentRaw, truncateToDisplayWidth } from "../../../utils/format";
import { Button, NumberField, Prose, TextField } from "../../ui";
import { DelayedMark, delayedMarkWidth } from "../../ui/delayed-mark";
import { useFreeQuoteDelay } from "../../../api-client/plan-access";
import { useRemoteUiNode } from "../../../remote/semantic-tree";
import { remoteStringValue } from "../../../remote/semantic-helpers";
import { logFailure } from "../../../utils/log-failure";
import { wrapTextLines } from "../../../utils/text-wrap";
import { ONBOARDING_DESKTOP } from "../onboarding-frame";
import { useAppLanguage } from "../../../i18n/react";
import {
  onboardingErrorText,
  onboardingExistingText,
  onboardingTemplate,
  onboardingText,
} from "../display";
import {
  POSITION_FIELDS,
  type OnboardingPositionRow,
  type OnboardingPositionsState,
  type PositionFieldId,
} from "../wizard-positions";

/** Removes the position under the keyboard cursor; the wizard binds it. */
export const REMOVE_POSITION_KEY = "d";

/** Rows the terminal card has room for. */
const TUI_VISIBLE_ROWS = 4;

const FIELD_LABELS: Record<PositionFieldId, string> = {
  ticker: "Ticker",
  shares: "Shares",
  avgCost: "Avg cost",
  currency: "Currency",
};

const FIELD_PLACEHOLDERS: Record<Exclude<PositionFieldId, "currency">, string> = {
  ticker: "e.g. AAPL",
  shares: "optional",
  avgCost: "last price",
};

/** A field's label; the size counts contracts once the symbol is a future. */
function fieldLabel(field: PositionFieldId, state: Pick<OnboardingPositionsState, "quantityLabel">): string {
  return onboardingExistingText(field === "shares" ? state.quantityLabel : FIELD_LABELS[field]);
}

/** A blank Currency shows the code it will save, as the AP form does. */
function fieldPlaceholder(field: PositionFieldId, state: OnboardingPositionsState): string {
  return field === "currency" ? state.blankCurrency : t(FIELD_PLACEHOLDERS[field]);
}

/** Company name and last price for the symbol being typed, or why it will not resolve. */
function PreviewLine({ preview, error, width }: Pick<OnboardingPositionsState, "preview" | "error"> & { width?: number }) {
  const language = useAppLanguage();
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  // Signed out or free, the price is the delayed one, and says so: setup covers the status bar's note.
  const delay = useFreeQuoteDelay(preview.status === "ready" ? preview.quote : null);
  if (error) return <Text fg={colors.negative} wrapText>{onboardingErrorText(error, language)}</Text>;
  if (preview.status === "idle") return null;
  if (preview.status === "checking") {
    return <Text fg={colors.textDim}>{tf("{query} checking...", { query: preview.query })}</Text>;
  }
  if (preview.status === "missing") return <Text fg={colors.textMuted}>{onboardingErrorText(preview.message, language)}</Text>;
  // The regular session's last and move, as `ticker` headlines them: after the close, that close.
  const headline = getRegularSessionDisplay(preview.quote);
  const price = headline?.price;
  const change = headline?.changePercent;
  // The listing's own decimals for both prices, so an after-hours 723.30 does not read 723.3 beside 728.08.
  const priceOptions = { ...liveQuoteFormatOptions(preview.quote, preview.quote?.currency), maxWidth: 12 };
  const priceText = price != null ? formatMarketPrice(price, priceOptions) : null;
  const changeText = change != null ? formatPercentRaw(change) : null;
  // A blank Avg cost saves the latest print, which the portfolio values at: an after-hours one is named beside
  // the close, as LAST marks it (AH 723.30).
  const latest = getLatestPrintDisplay(preview.quote);
  const extendedText = price != null && latest?.session && latest.price !== price
    ? `${EXTENDED_SESSION_MARKS[latest.session]} ${formatMarketPrice(latest.price, priceOptions)}` : null;
  const duplicateText = preview.duplicate ? onboardingExistingText("  already added", language) : null;
  // Only the name gives way to a narrow row, cut on its right behind an ellipsis: the symbol, price and move keep
  // every cell. The terminal cuts it to the cells the rest leaves; the desktop clips it at its box's edge.
  const nameRoom = width == null || desktop ? null : width - displayWidth(preview.symbol) - 2
    - (priceText ? 2 + displayWidth(priceText) : 0) - (changeText ? 1 + displayWidth(changeText) : 0)
    - (extendedText ? 1 + displayWidth(extendedText) : 0)
    - (priceText && delay != null ? 1 + delayedMarkWidth(delay, false) : 0) - (duplicateText ? displayWidth(duplicateText) : 0);
  const name = preview.name && nameRoom != null ? truncateToDisplayWidth(preview.name, nameRoom) : preview.name;
  return (
    <Box flexDirection="column" minWidth={0} flexShrink={0}>
      <Box flexDirection="row" alignItems="center" minWidth={0} overflow="hidden" height={desktop ? undefined : 1}>
        <Box flexShrink={0}><Text fg={colors.text} attributes={TextAttributes.BOLD}>{preview.symbol}</Text></Box>
        {name ? (
          <Box flexShrink={1} minWidth={0} overflow="hidden" paddingLeft={2}><Text fg={colors.textDim}>{name}</Text></Box>
        ) : null}
        {priceText ? <Box flexShrink={0} paddingLeft={2}><Text fg={colors.text}>{priceText}</Text></Box> : null}
        {changeText ? <Box flexShrink={0} paddingLeft={1}><Text fg={shownPriceColor(change!, 2, colors)}>{changeText}</Text></Box> : null}
        {extendedText ? <Box flexShrink={0} paddingLeft={1}><Text fg={colors.textDim}>{extendedText}</Text></Box> : null}
        {priceText && delay != null ? <Box flexShrink={0} paddingLeft={1}><DelayedMark minutes={delay} /></Box> : null}
        {duplicateText ? <Box flexShrink={0}><Text fg={colors.textMuted}>{duplicateText}</Text></Box> : null}
      </Box>
      {price != null ? <Text fg={colors.textDim} wrapText>{previewTime(preview, language)}</Text> : null}
    </Box>
  );
}

function previewTime(
  preview: OnboardingPositionsState["preview"],
  language: ReturnType<typeof useAppLanguage> = getLanguage(),
): string {
  if (preview.status !== "ready") return "";
  const time = regularSessionValuationTime(preview.quote);
  return time
    ? onboardingTemplate("As of {time}", { time: formatReaderTime(time) }, language)
    : onboardingText("Price time unavailable", language);
}

const wholeCurrencyFormatters = new Map<string, Intl.NumberFormat>();

/** Position value rounded to whole units: cents add noise next to a share count. */
function formatWholeCurrency(value: number, currency: string): string {
  const major = heldCurrencyUnit(currency).currency || currency;
  let formatter = wholeCurrencyFormatters.get(major);
  if (!formatter) {
    try {
      formatter = new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: major,
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
      });
    } catch {
      formatter = new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    }
    wholeCurrencyFormatters.set(major, formatter);
  }
  return formatter.format(value);
}

function positionSummary(row: OnboardingPositionRow): string {
  if (row.shares === null) return t("following");
  const shares = Number.isInteger(row.shares) ? String(row.shares) : row.shares.toFixed(4).replace(/\.?0+$/, "");
  const minorCost = heldCurrencyUnit(row.costCurrency).divisor !== 1;
  const cost = row.avgCost === null ? ""
    : minorCost ? ` @ ${formatMarketCostWithCurrency(row.avgCost, row.costCurrency, { maxWidth: 12 })}`
    : ` @ ${formatMarketPrice(row.avgCost, { maxWidth: 12 })}`;
  return `${shares}${cost}`;
}

/** The longest symbol a list's symbol column fits whole; a longer one is cut with an ellipsis. */
const SYMBOL_COLUMN_MAX = 15;

/**
 * Cells the list's symbol column takes: its longest symbol and one before the size, at least the 8 a short
 * ticker had. At a fixed 8 cells, ZENITHBANK or SHEL:LSE ran into the size beside it ("SHEL:LSEfollowing").
 */
function symbolColumnWidth(rows: readonly OnboardingPositionRow[]): number {
  return Math.max(8, ...rows.map((row) => Math.min(SYMBOL_COLUMN_MAX, displayWidth(row.label)) + 1));
}

type ScrollTarget = {
  matches?(selector: string): boolean;
  scrollIntoView?(options: { block: "nearest" }): void;
};

function DesktopPositionRow({
  row,
  symbolWidth,
  selected,
  onRemove,
}: {
  row: OnboardingPositionRow;
  /** Columns of the symbol column, which every row shares (symbolColumnWidth). */
  symbolWidth: number;
  /** Under the keyboard cursor: lit like a hovered row, with its Remove key shown. */
  selected: boolean;
  onRemove: (symbol: string) => void;
}) {
  const colors = useThemeColors();
  const [hovered, setHovered] = useState(false);
  const rowRef = useRef<ScrollTarget | null>(null);
  useEffect(() => {
    // The pointer lit it: scrolling now would slide another row under it.
    if (!selected || rowRef.current?.matches?.(":hover")) return;
    rowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const lit = hovered || selected;
  return (
    <Box
      ref={rowRef}
      flexDirection="row"
      alignItems="center"
      minWidth={0}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      style={{
        height: 32,
        padding: "0 var(--gloom-space-sm)",
        borderRadius: "var(--gloom-radius-md)",
        backgroundColor: lit ? "var(--gloom-hover-fill)" : "transparent",
      }}
      data-gloom-role="onboarding-position"
    >
      <Box style={{ width: `max(64px, ${symbolWidth}ch)`, flexShrink: 0 }}>
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{truncateToDisplayWidth(row.label, symbolWidth - 1)}</Text>
      </Box>
      <Box flexGrow={1} minWidth={0} overflow="hidden">
        <Text fg={colors.textDim}>{row.name}</Text>
      </Box>
      <Box flexShrink={0} style={{ marginLeft: "var(--gloom-space-lg)" }}>
        <Text fg={colors.text}>{positionSummary(row)}</Text>
      </Box>
      <Box flexShrink={0} justifyContent="flex-end" flexDirection="row" style={{ width: 96 }}>
        <Text fg={row.value === null ? colors.textMuted : colors.textBright}>
          {row.value === null ? "" : formatWholeCurrency(row.value, row.currency)}
        </Text>
      </Box>
      <Box flexShrink={0} justifyContent="flex-end" flexDirection="row" style={{ width: 64, marginLeft: 8 }}>
        {lit ? (
          <Button
            label="Remove"
            variant="plain"
            compact
            stopPropagation
            shortcut={selected ? REMOVE_POSITION_KEY : undefined}
            onPress={() => onRemove(row.symbol)}
          />
        ) : null}
      </Box>
    </Box>
  );
}

function DesktopPositionsPanel({
  state,
  inputRef,
  editing,
  selectedSymbol,
}: PositionsPanelProps) {
  const colors = useThemeColors();
  const symbolWidth = symbolColumnWidth(state.positions);
  const fieldProps = (field: PositionFieldId, index: number) => ({
    label: fieldLabel(field, state),
    inputRef: index === state.fieldIdx ? inputRef : undefined,
    value: state.draft[field],
    placeholder: fieldPlaceholder(field, state),
    focused: editing && index === state.fieldIdx && !state.submitting,
    size: "comfortable" as const,
    backgroundColor: colors.panel,
    textColor: colors.text,
    onMouseDown: () => state.focusField(index),
  });

  return (
    <Box flexDirection="column" style={{ marginTop: ONBOARDING_DESKTOP.afterHeader }}>
      <Box flexDirection="row" alignItems="flex-end" style={{ gap: 10 }}>
        <Box flexGrow={1} minWidth={0}>
          <TextField {...fieldProps("ticker", 0)} onChange={(value) => state.setField("ticker", value)} />
        </Box>
        <Box style={{ width: 96, flexShrink: 0 }}>
          <NumberField {...fieldProps("shares", 1)} allowNegative onChange={(value) => state.setField("shares", value)} />
        </Box>
        <Box style={{ width: 128, flexShrink: 0 }}>
          <NumberField {...fieldProps("avgCost", 2)} onChange={(value) => state.setField("avgCost", value)} />
        </Box>
        <Box style={{ width: 80, flexShrink: 0 }}>
          <TextField {...fieldProps("currency", 3)} onChange={(value) => state.setField("currency", value)} />
        </Box>
        <Box style={{ flexShrink: 0 }}>
          <Button
            label={state.submitting ? "Adding..." : "Add"}
            variant="secondary"
            height="26px"
            disabled={state.submitting}
            onPress={() => { void state.addPosition(); }}
          />
        </Box>
      </Box>
      <Box style={{ minHeight: 18, marginTop: 8 }}>
        <PreviewLine preview={state.preview} error={state.error} />
      </Box>
      {state.positions.length > 0 ? (
        <Box flexDirection="column" style={{ marginTop: 16, maxHeight: 200, overflowY: "auto" }}>
          {state.positions.map((row) => (
            <DesktopPositionRow
              key={row.symbol}
              row={row}
              symbolWidth={symbolWidth}
              selected={row.symbol === selectedSymbol}
              onRemove={(symbol) => { void state.removePosition(symbol); }}
            />
          ))}
        </Box>
      ) : null}
    </Box>
  );
}

function TuiFieldRow({
  field,
  index,
  state,
  inputRef,
  editing,
}: {
  field: PositionFieldId;
  index: number;
  state: OnboardingPositionsState;
  inputRef: RefObject<InputRenderable | null>;
  editing: boolean;
}) {
  const colors = useThemeColors();
  const active = editing && index === state.fieldIdx;
  const value = state.draft[field];
  const Field = field === "ticker" || field === "currency" ? TextField : field === "shares" ? SignedNumberField : NumberField;
  return (
    <Box height={1} flexDirection="row">
      <Box width={10} flexShrink={0}>
        <Text fg={active ? colors.text : colors.textDim} attributes={active ? TextAttributes.BOLD : 0}>
          {fieldLabel(field, state)}
        </Text>
      </Box>
      <Box width={14} flexShrink={0} onMouseDown={() => state.focusField(index)}>
        {active ? (
          <Field
            inputRef={inputRef}
            value={value}
            placeholder={fieldPlaceholder(field, state)}
            focused={!state.submitting}
            backgroundColor={colors.panel}
            textColor={colors.text}
            onChange={(next) => state.setField(field, next)}
          />
        ) : (
          <Text fg={value ? colors.text : colors.textMuted}>{value || fieldPlaceholder(field, state)}</Text>
        )}
      </Box>
      {/* The form's last field ends in Add, as the desktop's row does, so a mouse adds the row without Enter. */}
      {index === POSITION_FIELDS.length - 1 ? (
        <Box flexShrink={0} paddingLeft={1}>
          <Button
            label={state.submitting ? "Adding..." : "Add"}
            variant="secondary"
            compact
            disabled={state.submitting}
            onPress={() => { void state.addPosition().catch(logFailure("onboarding.positions", "Add position failed")); }}
          />
        </Box>
      ) : null}
    </Box>
  );
}

/**
 * The line under the form: what Enter does, and how the step goes on. It
 * needs one ticker; once one is listed, Enter on the empty Ticker field
 * continues, as Continue does.
 */
function positionsHint(editing: boolean, count: number): string {
  if (!editing && count > 0) return tf("Enter continues · a adds another{broker}", { broker: "" });
  const enter = editing ? t("Enter: next field, then add") : t("Enter to add a ticker");
  return `${enter} · ${count > 0 ? t("Enter on an empty ticker: continue") : t("Add one ticker to continue")}`;
}

/** The size held: negative for a short. */
function SignedNumberField(props: ComponentProps<typeof NumberField>) {
  return <NumberField {...props} allowNegative />;
}

/** Cells the note under the terminal's form wraps across in a card `columns` wide: its two cells of indent on each side. */
const tuiNoteWidth = (columns: number) => Math.max(8, columns - 4);

/** The line under the terminal's form, as TuiPositionsPanel draws it. */
function tuiPositionsNote(state: OnboardingPositionsState, editing: boolean): string {
  return state.error
    ? onboardingErrorText(state.error)
    : (state.submitting ? t("adding...") : positionsHint(editing, state.positions.length));
}

/**
 * The rows the terminal's panel takes at `width` columns: the fields, the
 * note under them as it wraps, the heading and the rows it lists, and the
 * line on adding more later. The card is as tall as what it holds.
 */
export function tuiPositionsPanelRows(state: OnboardingPositionsState, editing: boolean, width: number): number {
  const noteRows = wrapTextLines(tuiPositionsNote(state, editing), tuiNoteWidth(width)).length;
  const previewRows = state.preview.status === "idle" ? 0
    : state.preview.status === "ready" ? 1 + wrapTextLines(previewTime(state.preview), tuiNoteWidth(width)).length : 1;
  return POSITION_FIELDS.length + previewRows + noteRows + 4 + Math.min(state.positions.length, TUI_VISIBLE_ROWS);
}

function TuiPositionsPanel({ state, inputRef, editing, selectedSymbol, shortcut, columns }: PositionsPanelProps) {
  const colors = useThemeColors();
  // The newest rows, until the cursor climbs above them.
  const selectedIndex = state.positions.findIndex((row) => row.symbol === selectedSymbol);
  const lastWindowStart = Math.max(0, state.positions.length - TUI_VISIBLE_ROWS);
  const windowStart = selectedIndex >= 0 ? Math.min(lastWindowStart, selectedIndex) : lastWindowStart;
  const rows = state.positions.slice(windowStart, windowStart + TUI_VISIBLE_ROWS);
  // Of every row, not the four shown, so the column holds still as the cursor scrolls them.
  const symbolWidth = symbolColumnWidth(state.positions);
  return (
    <Box flexDirection="column" paddingX={2}>
      {POSITION_FIELDS.map((field, index) => (
        <TuiFieldRow key={field} field={field} index={index} state={state} inputRef={inputRef} editing={editing} />
      ))}
      <PreviewLine preview={state.preview} error={null} {...columns ? { width: tuiNoteWidth(columns) } : {}} />
      {/* Wraps in a narrow window (64 columns) rather than cutting how the step goes on, at the words the
          card's height counted (tuiPositionsPanelRows), so the card holds every line it draws. */}
      <Box flexShrink={0} flexDirection="column">
        {columns ? (
          <Prose
            text={tuiPositionsNote(state, editing)}
            width={tuiNoteWidth(columns)}
            figures={false}
            color={state.error ? colors.negative : state.submitting ? colors.textDim : colors.textMuted}
          />
        ) : (
          <Text fg={state.error ? colors.negative : state.submitting ? colors.textDim : colors.textMuted} wrapText>
            {tuiPositionsNote(state, editing)}
          </Text>
        )}
      </Box>
      <Box height={1} />
      <Box height={1} flexDirection="row" overflow="hidden">
        <Text fg={colors.textDim} attributes={TextAttributes.BOLD}>
          {tf("Positions ({count})", { count: state.positions.length })}
        </Text>
      </Box>
      {rows.map((row) => {
        const selected = row.symbol === selectedSymbol;
        return (
          <Box
            key={row.symbol}
            height={1}
            flexDirection="row"
            overflow="hidden"
            backgroundColor={selected ? colors.selected : undefined}
          >
            <Box width={symbolWidth} flexShrink={0}>
              <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{truncateToDisplayWidth(row.label, symbolWidth - 1)}</Text>
            </Box>
            <Box width={18} flexShrink={0} overflow="hidden">
              <Text fg={colors.text}>{positionSummary(row)}</Text>
            </Box>
            <Box flexGrow={1} minWidth={0} overflow="hidden">
              <Text fg={colors.textDim}>{row.value === null ? row.name : formatWholeCurrency(row.value, row.currency)}</Text>
            </Box>
            {selected ? (
              <Box flexShrink={0}>
                <Button
                  label="Remove"
                  variant="plain"
                  compact
                  shortcut={REMOVE_POSITION_KEY}
                  onPress={() => { void state.removePosition(row.symbol); }}
                />
              </Box>
            ) : null}
          </Box>
        );
      })}
      <Box height={1} />
      <Box height={1} overflow="hidden">
        <Text fg={colors.textMuted}>{tf("Later: {shortcut}, then AP.", { shortcut })}</Text>
      </Box>
    </Box>
  );
}

export interface PositionsPanelProps {
  state: OnboardingPositionsState;
  inputRef: RefObject<InputRenderable | null>;
  editing: boolean;
  /** The row under the keyboard cursor; null while a field has the keyboard. */
  selectedSymbol: string | null;
  /** Command bar shortcut in the host's notation, e.g. "Ctrl+K". */
  shortcut: string;
  /** The terminal card's content columns, the width its height counts the note's lines at. */
  columns?: number;
}

/**
 * One field of the position form as remote control fills it, the same on both
 * hosts: the terminal draws only the field being typed in as an input, and
 * Enter there is the card's key, not the input's. `submit` adds the position,
 * as the desktop's Add button does.
 */
function RemotePositionField({ field, index, state, editing }: { field: PositionFieldId; index: number; state: OnboardingPositionsState; editing: boolean }) {
  const language = useAppLanguage();
  useRemoteUiNode({
    role: "form-field",
    label: fieldLabel(field, state),
    disabled: state.submitting,
    actions: {
      focus: () => state.focusField(index),
      setValue: (input) => state.setField(field, remoteStringValue(input)),
      submit: () => state.addPosition(),
    },
    metadata: {
      fieldId: field,
      fieldType: field === "shares" || field === "avgCost" ? "number" : "text",
      active: editing && index === state.fieldIdx,
      value: state.draft[field],
      placeholder: fieldPlaceholder(field, state),
      ...(field === "ticker" && state.error ? { error: onboardingErrorText(state.error, language) } : {}),
    },
  });
  return null;
}

/** The positions added so far, as remote control reads them; `remove` takes one off by its symbol or index. */
function RemotePositionList({ state }: { state: OnboardingPositionsState }) {
  const language = useAppLanguage();
  useRemoteUiNode({
    role: "list",
    label: onboardingExistingText("Positions", language),
    actions: {
      remove: (input) => {
        const record = input && typeof input === "object" ? input as { id?: unknown; index?: unknown } : {};
        const symbol = typeof record.index === "number"
          ? state.positions[record.index]?.symbol
          : typeof record.id === "string" ? record.id : remoteStringValue(input, "");
        const row = state.positions.find((entry) => entry.symbol === symbol?.toUpperCase());
        if (!row) throw new Error(`No position ${symbol ? `"${symbol}"` : "at that index"} is listed.`);
        return state.removePosition(row.symbol);
      },
    },
    metadata: {
      items: state.positions.map((row, index) => ({ index, id: row.symbol, label: row.label, detail: positionSummary(row) })),
    },
  });
  return null;
}

export function PositionsPanel(props: PositionsPanelProps) {
  useAppLanguage();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  return (
    <>
      {POSITION_FIELDS.map((field, index) => (
        <RemotePositionField key={field} field={field} index={index} state={props.state} editing={props.editing} />
      ))}
      <RemotePositionList state={props.state} />
      {desktop ? <DesktopPositionsPanel {...props} /> : <TuiPositionsPanel {...props} />}
    </>
  );
}
