import { Box, Text, useUiHost, TextAttributes, type InputRenderable } from "../ui";
import { useState, useRef, useEffect } from "react";
import { type PromptContext, useDialogKeyboard } from "../ui/dialog";
import type { Quote } from "../types/financials";
import { colors } from "../theme/colors";
import { formatMarketPrice } from "../market-data/market/format";
import { formatTradeSize, padTo } from "../utils/format";
import { DialogFrame, ListView, NumberField } from "./ui";
import { matchesNavigationKey, useKeybindings } from "../app/keybindings";
import { useAppLanguage } from "../i18n/react";
import {
  priceSelectorContext,
  priceSelectorPresetLabel,
  priceSelectorText,
} from "./price-selector-display";

interface PricePreset {
  label: string;
  value: number;
  detail?: string;
}

export interface PriceSelectorDialogProps {
  label: string;
  currentValue?: number;
  quote?: Quote;
  assetCategory?: string;
}

function buildPresets(quote: Quote | undefined): PricePreset[] {
  if (!quote) return [];
  const presets: PricePreset[] = [];
  if (quote.bid != null && quote.bid > 0) {
    presets.push({ label: "Bid", value: quote.bid, detail: quote.bidSize != null ? `× ${formatTradeSize(quote.bidSize)}` : undefined });
  }
  if (quote.ask != null && quote.ask > 0) {
    presets.push({ label: "Ask", value: quote.ask, detail: quote.askSize != null ? `× ${formatTradeSize(quote.askSize)}` : undefined });
  }
  if (quote.price > 0) {
    presets.push({ label: "Last", value: quote.price });
  }
  if (quote.mark != null && quote.mark > 0) {
    presets.push({ label: "Mark", value: quote.mark });
  }
  if (quote.high != null && quote.high > 0) {
    presets.push({ label: "High", value: quote.high });
  }
  if (quote.low != null && quote.low > 0) {
    presets.push({ label: "Low", value: quote.low });
  }
  if (quote.previousClose != null && quote.previousClose > 0) {
    presets.push({ label: "Prev Close", value: quote.previousClose });
  }
  return presets;
}

const CUSTOM_INDEX = -1;

export function PriceSelectorDialog({
  resolve,
  dialogId,
  label,
  currentValue,
  quote,
  assetCategory,
}: PromptContext<string> & PriceSelectorDialogProps) {
  const language = useAppLanguage();
  const desktop = useUiHost().kind === "desktop-web";
  const presets = buildPresets(quote);
  const navigation = useKeybindings();
  const [index, setIndex] = useState(0);
  const [mode, setMode] = useState<"list" | "input">(presets.length > 0 ? "list" : "input");
  const [customValue, setCustomValue] = useState("");
  const inputRef = useRef<InputRenderable>(null);

  useEffect(() => {
    if (mode === "input") inputRef.current?.focus?.();
  }, [mode]);

  useDialogKeyboard((event) => {
    event.stopPropagation();

    if (event.name === "escape") {
      resolve("");
      return;
    }

    if (mode === "list") {
      if (matchesNavigationKey(navigation, "up", event)) {
        setIndex((current) => Math.max(0, current - 1));
      } else if (matchesNavigationKey(navigation, "down", event)) {
        if (index < presets.length - 1) {
          setIndex((current) => current + 1);
        } else {
          setMode("input");
          setIndex(CUSTOM_INDEX);
        }
      } else if (event.name === "enter" || event.name === "return") {
        if (presets[index]) {
          resolve(String(presets[index].value));
        }
      } else if (event.name === "tab") {
        setMode("input");
        setIndex(CUSTOM_INDEX);
      } else if (event.sequence && /^[0-9.]$/.test(event.sequence)) {
        setMode("input");
        setIndex(CUSTOM_INDEX);
        setCustomValue(event.sequence);
      }
    } else {
      if (event.name === "up" || (event.name === "tab" && presets.length > 0)) {
        setMode("list");
        setIndex(presets.length - 1);
      } else if (event.name === "enter" || event.name === "return") {
        resolve(customValue.trim());
      }
    }
  }, { scope: dialogId, allowEditable: true });

  // The preset names are short and fixed (Prev Close is the longest): padded, never cut.
  const presetWidth = 12;

  return (
    <DialogFrame
      title={label}
      footer={
        mode === "list"
          ? priceSelectorText("↑↓ or hover to choose · Enter/click select · Tab or ↓ for custom · Esc cancel", language)
          : priceSelectorText("Type a price · Enter confirm · ↑ or Tab back to presets · Esc cancel", language)
      }
      // The pointer picks a row or the field there, and the close button stands for Esc.
      desktopFooter={{
        keys: mode === "list"
          ? [{ key: "↑↓", label: priceSelectorText("choose", language) }, { key: "Enter", label: priceSelectorText("select", language) }]
          : [{ key: "Enter", label: priceSelectorText("confirm", language) }, ...(presets.length > 0 ? [{ key: "Up", label: priceSelectorText("presets", language) }] : [])],
      }}
      onClose={() => resolve("")}
    >
      <Box flexDirection="column">
        {/* A phone wraps the quote line; the terminal keeps it on one row. */}
        <Text fg={colors.textDim} {...(desktop ? { wrapText: true } : {})}>{priceSelectorContext(quote, assetCategory, language)}</Text>
        <Box height={1} />

        {presets.length > 0 && (
          <>
            <ListView
              items={presets.map((preset) => ({
                id: preset.label,
                label: priceSelectorPresetLabel(preset.label, language),
                translate: false,
              }))}
              selectedIndex={mode === "list" ? index : -1}
              bgColor={colors.bg}
              // Hover picks the preset Enter takes, as the footer says. Not
              // while typing a custom price: passing over the list must not
              // pull focus from the field.
              selectOnHover={mode === "list"}
              onSelect={(nextIndex) => {
                setMode("list");
                setIndex(nextIndex);
              }}
              onActivate={(_, nextIndex) => resolve(String(presets[nextIndex]?.value ?? ""))}
              renderRow={(item, state) => {
                const preset = presets.find((entry) => entry.label === item.id);
                return (
                  <Box flexDirection="row">
                    <Text fg={state.selected ? colors.selectedText : colors.textDim}>
                      {state.selected ? "▸ " : "  "}
                    </Text>
                    <Text fg={state.selected ? colors.text : colors.textDim} attributes={state.selected ? TextAttributes.BOLD : 0}>
                      {padTo(item.label, presetWidth)}
                    </Text>
                    <Text fg={state.selected ? colors.text : colors.textMuted}>
                      {preset ? formatMarketPrice(preset.value, { assetCategory }) : ""}
                    </Text>
                    {preset?.detail && (
                      <Text fg={colors.textDim}>{`  ${preset.detail}`}</Text>
                    )}
                  </Box>
                );
              }}
            />
            <Box height={1} />
          </>
        )}

        <Box flexDirection="row" onMouseDown={() => { setMode("input"); setIndex(CUSTOM_INDEX); }}>
          <Text fg={mode === "input" ? colors.text : colors.textDim}>
            {mode === "input" ? "▸ " : "  "}{priceSelectorText("Custom:", language)}{" "}
          </Text>
          <NumberField
            inputRef={inputRef}
            focused={mode === "input"}
            value={customValue}
            placeholder={currentValue != null ? String(currentValue) : priceSelectorText("type a price", language)}
            onChange={setCustomValue}
            onSubmit={(submittedValue) => resolve(submittedValue.trim())}
          />
        </Box>
      </Box>
    </DialogFrame>
  );
}
