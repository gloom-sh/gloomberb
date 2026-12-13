import { useRef, useState } from "react";
import { Button, NumberField, TextField, SelectButton, Notice, type SelectControl } from "../../../../components";
import { useInputCapture, useShortcut } from "../../../../public/react";
import { Box, ScrollBox } from "../../../../ui";
import { useDialogState } from "../../../../ui/dialog";
import { isPlainKey } from "../../../../utils/keyboard";
import { parseScenarioInputFields } from "./state";
import { ambiguousNumberMessage, parseTypedNumber } from "../../../../utils/decimal-comma";
import { parseScenarioLegFields, type ScenarioLeg, type ScenarioPosition, type ScenarioControls } from "./model";
import { errorMessage } from "../../../../utils/errors";

/** Format an editable numeric input without IEEE-754 float tails (e.g. 4.365538812785388 -> "4.37"). */
export function formatScenarioFieldNumber(value: number, maxDecimals: number): string {
  if (!Number.isFinite(value)) return "";
  const rounded = Number(value.toFixed(maxDecimals));
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

type LegFields = Record<"strike" | "expiration" | "quantity" | "price" | "volatility" | "multiplier", string>;

/** Shared by Enter and the Save leg button. Only commit after every field validates. */
export function saveScenarioLeg(id: string, side: ScenarioLeg["side"], direction: string, fields: LegFields,
  onSave: (leg: ScenarioLeg) => void): void {
  const numeric = (value: string, label: string) => {
    const parsed = parseTypedNumber(value);
    if (parsed.kind === "ambiguous") throw new Error(`${label} ${ambiguousNumberMessage(value, parsed)}`);
    if (parsed.kind !== "number") throw new Error(`${label} must be a number.`);
    return parsed.value;
  };
  const quantity = numeric(fields.quantity, "Contracts");
  if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error("Contracts must be a positive whole number.");
  const multiplier = numeric(fields.multiplier, "Units per contract");
  if (!Number.isSafeInteger(multiplier) || multiplier <= 0) throw new Error("Units per contract must be a positive whole number.");
  const parsed = parseScenarioLegFields([side, String(numeric(fields.strike, "Strike")), fields.expiration.trim(),
    String(direction === "sell" ? -quantity : quantity), String(numeric(fields.price, "Entry price")),
    String(numeric(fields.volatility, "IV")), String(multiplier)]);
  onSave({ ...parsed, id });
}

export function ScenarioLegEditor({ leg, focused, width, onSave, onCancel }: {
  leg: ScenarioLeg; focused: boolean; width: number;
  onSave: (leg: ScenarioLeg) => void; onCancel: () => void;
}) {
  const [side, setSide] = useState(leg.side);
  const [direction, setDirection] = useState(leg.quantity < 0 ? "sell" : "buy");
  const [fields, setFields] = useState(() => ({
    strike: formatScenarioFieldNumber(leg.strike, 4),
    expiration: new Date(leg.expiration * 1000).toISOString().slice(0, 10),
    quantity: String(Math.abs(leg.quantity)),
    price: formatScenarioFieldNumber(leg.price, 4),
    volatility: formatScenarioFieldNumber(leg.volatility * 100, 2),
    multiplier: String(leg.multiplier),
  }));
  type Field = keyof typeof fields;
  const fieldIds: Field[] = ["strike", "expiration", "quantity", "price", "volatility", "multiplier"];
  type FocusId = "side" | "direction" | Field | "save" | "cancel";
  const [active, setActive] = useState<FocusId>("strike");
  // Tab walks the form in reading order, including the Save and Cancel buttons at the bottom.
  const focusIds: readonly FocusId[] = ["side", "direction", ...fieldIds, "save", "cancel"];
  const sideControl = useRef<SelectControl>(null), directionControl = useRef<SelectControl>(null);
  const [error, setError] = useState<string | null>(null);
  // While the Option or Position choice dialog is open it owns Escape, Enter and
  // Tab; the form must not cancel itself or move focus underneath it.
  const dialogOpen = useDialogState((state) => state.isOpen);
  useInputCapture(focused);
  const submit = () => {
    try {
      saveScenarioLeg(leg.id, side, direction, fields, onSave);
    } catch (error) { setError(errorMessage(error)); }
  };
  useShortcut((event) => {
    if (event.name === "tab") {
      event.preventDefault(); event.stopPropagation();
      setActive((current) => focusIds[(focusIds.indexOf(current) + (event.shift ? -1 : 1) + focusIds.length) % focusIds.length]!);
    } else if (["enter", "return", "space"].includes(event.name ?? "") && (active === "side" || active === "direction")) {
      event.preventDefault(); event.stopPropagation();
      (active === "side" ? sideControl : directionControl).current?.open();
    } else if (["enter", "return", "space"].includes(event.name ?? "") && (active === "save" || active === "cancel")) {
      event.preventDefault(); event.stopPropagation();
      if (active === "save") submit();
      else onCancel();
    } else if ((active === "side" || active === "direction") && isPlainKey(event, "left", "right", "h", "l")) {
      // Both choices have two values, so stepping either way flips it in place.
      event.preventDefault(); event.stopPropagation();
      if (active === "side") setSide((current) => current === "call" ? "put" : "call");
      else setDirection((current) => current === "sell" ? "buy" : "sell");
    } else if ((active === "save" || active === "cancel") && isPlainKey(event, "left", "right", "h", "l")) {
      event.preventDefault(); event.stopPropagation();
      setActive((current) => current === "save" ? "cancel" : "save");
    } else if (event.name === "escape") {
      event.preventDefault(); event.stopPropagation(); onCancel();
    }
  }, { enabled: focused && !dialogOpen, phase: "before", allowEditable: true, scope: "osa-leg-form" });
  const labels: Record<Field, string> = { strike: "Strike", expiration: "Expiry (YYYY-MM-DD)",
    quantity: "Contracts", price: "Entry price / unit", volatility: "IV %", multiplier: "Units / contract" };
  const fieldWidth = Math.max(16, Math.min(32, Math.floor((width - 5) / 2)));
  return <ScrollBox scrollY flexGrow={1} flexBasis={0} minHeight={0}>
    <Box paddingX={1} flexDirection="column" gap={1}>
      <Box flexDirection="row" gap={3}>
        <SelectButton label="Option" controlRef={sideControl} onFocus={() => setActive("side")} emphasized={active === "side"} value={side} onChange={(value) => setSide(value as ScenarioLeg["side"])}
          options={[{ value: "call", label: "Call" }, { value: "put", label: "Put" }]} />
        <SelectButton label="Position" controlRef={directionControl} onFocus={() => setActive("direction")} emphasized={active === "direction"} value={direction} onChange={setDirection}
          options={[{ value: "buy", label: "Buy" }, { value: "sell", label: "Sell" }]} />
      </Box>
      {[0, 2, 4].map((offset) => <Box key={offset} flexDirection="row" gap={3}>
        {fieldIds.slice(offset, offset + 2).map((id) => {
          const props = { label: labels[id], width: fieldWidth, value: fields[id], focused: focused && active === id,
            onMouseDown: () => setActive(id), onChange: (value: string) => setFields((current) => ({ ...current, [id]: value })),
            onSubmit: submit };
          return id === "expiration" ? <TextField key={id} {...props} />
            : <NumberField key={id} {...props} allowDecimal={!["quantity", "multiplier"].includes(id)} />;
        })}
      </Box>)}
      {error && <Notice tone="warning">{error}</Notice>}
      <Box flexDirection="row" gap={2}>
        <Button label="Save leg" variant="primary" active={focused && active === "save"} onPress={submit} />
        <Button label="Cancel" variant="secondary" active={focused && active === "cancel"} onPress={onCancel} />
      </Box>
    </Box>
  </ScrollBox>;
}

export function ScenarioSaveForm({ focused, onSave, onCancel }: {
  focused: boolean; onSave: (name: string) => void; onCancel: () => void;
}) {
  const [name, setName] = useState("");
  type FocusId = "name" | "save" | "cancel";
  const focusIds: readonly FocusId[] = ["name", "save", "cancel"];
  const [active, setActive] = useState<FocusId>("name");
  useInputCapture(focused);
  const submit = () => { if (name.trim()) onSave(name.trim()); };
  useShortcut((event) => {
    if (event.name === "tab") {
      event.preventDefault(); event.stopPropagation();
      setActive((current) => focusIds[(focusIds.indexOf(current) + (event.shift ? -1 : 1) + focusIds.length) % focusIds.length]!);
    } else if (["enter", "return", "space"].includes(event.name ?? "") && (active === "save" || active === "cancel")) {
      event.preventDefault(); event.stopPropagation();
      if (active === "save") submit();
      else onCancel();
    } else if ((active === "save" || active === "cancel") && isPlainKey(event, "left", "right", "h", "l")) {
      event.preventDefault(); event.stopPropagation();
      setActive((current) => current === "save" ? "cancel" : "save");
    } else if (event.name === "escape") { event.preventDefault(); event.stopPropagation(); onCancel(); }
  }, { enabled: focused, phase: "before", allowEditable: true, scope: "osa-save-form" });
  return <Box flexDirection="column" gap={1} paddingX={1}>
    <TextField label="Strategy name" width={34} value={name} onChange={setName} focused={focused && active === "name"}
      onMouseDown={() => setActive("name")} onSubmit={submit} />
    <Box flexDirection="row" gap={2}>
      <Button label="Save" variant="primary" disabled={!name.trim()} active={focused && active === "save"} onPress={submit} />
      <Button label="Cancel" variant="secondary" active={focused && active === "cancel"} onPress={onCancel} />
    </Box>
  </Box>;
}

export function ScenarioInputsForm({ position, controls, focused, width, onSave, onCancel }: {
  position: ScenarioPosition; controls: ScenarioControls | null; focused: boolean; width: number;
  onSave: (position: ScenarioPosition, controls: ScenarioControls) => void; onCancel: () => void;
}) {
  const [fields, setFields] = useState({
    spot: formatScenarioFieldNumber(position.spot, 4),
    rate: formatScenarioFieldNumber(position.rate * 100, 2),
    dividendYield: formatScenarioFieldNumber(position.dividendYield * 100, 2),
    currency: position.currency,
    asOf: Number.isFinite(new Date(position.asOf).getTime()) ? new Date(position.asOf).toISOString() : "",
    spotRange: formatScenarioFieldNumber((controls?.spotRange ?? .3) * 100, 2),
  });
  type Field = keyof typeof fields;
  const vix = position.symbol === "^VIX";
  const keys: Field[] = vix ? ["spot", "rate", "currency", "asOf", "spotRange"]
    : ["spot", "rate", "dividendYield", "currency", "asOf", "spotRange"];
  type FocusId = Field | "save" | "cancel";
  const focusIds: readonly FocusId[] = [...keys, "save", "cancel"];
  const [active, setActive] = useState<FocusId>("spot");
  const [error, setError] = useState<string | null>(null);
  useInputCapture(focused);
  const submit = () => {
    try {
      const result = parseScenarioInputFields(position, vix ? { ...fields, dividendYield: fields.rate } : fields, controls);
      onSave(result.position, result.controls);
    } catch (error) { setError(errorMessage(error)); }
  };
  useShortcut((event) => {
    if (event.name === "tab") {
      event.preventDefault(); event.stopPropagation();
      setActive((current) => focusIds[(focusIds.indexOf(current) + (event.shift ? -1 : 1) + focusIds.length) % focusIds.length]!);
    } else if (["enter", "return", "space"].includes(event.name ?? "") && (active === "save" || active === "cancel")) {
      event.preventDefault(); event.stopPropagation();
      if (active === "save") submit();
      else onCancel();
    } else if ((active === "save" || active === "cancel") && isPlainKey(event, "left", "right", "h", "l")) {
      event.preventDefault(); event.stopPropagation();
      setActive((current) => current === "save" ? "cancel" : "save");
    } else if (event.name === "escape") { event.preventDefault(); event.stopPropagation(); onCancel(); }
  }, { enabled: focused, phase: "before", allowEditable: true, scope: "osa-input-form" });
  const labels = { spot: vix ? "VX (pts)" : "Underlying spot", rate: "Rate %", dividendYield: "Dividend yield %", currency: "Currency",
    asOf: "Valuation timestamp (UTC)", spotRange: "Spot range %" };
  return <ScrollBox scrollY flexGrow={1} flexBasis={0} minHeight={0}>
    <Box flexDirection="column" paddingX={1} gap={1}>
      {keys.map((key) => {
        const props = { label: labels[key], value: fields[key], width: Math.min(34, width - 2), focused: focused && active === key,
          onMouseDown: () => setActive(key), onChange: (value: string) => setFields((current) => ({ ...current, [key]: value })), onSubmit: submit };
        return key === "asOf" || key === "currency" ? <TextField key={key} {...props} />
          : <NumberField key={key} {...props} allowNegative={key === "rate" || key === "dividendYield"} />;
      })}
      {error && <Notice>{error}</Notice>}
      <Box flexDirection="row" gap={2}>
        <Button label="Apply inputs" variant="primary" active={focused && active === "save"} onPress={submit} />
        <Button label="Cancel" variant="secondary" active={focused && active === "cancel"} onPress={onCancel} />
      </Box>
    </Box>
  </ScrollBox>;
}
