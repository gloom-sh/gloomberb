import type { Dispatch } from "react";
import { t } from "../../../i18n";
import { FX_CURRENCIES } from "../../../plugins/builtin/markets/fx-matrix/pairs";
import type { AppAction, AppState } from "../../../state/app/context";
import { readBaseCurrency, withBaseCurrency } from "../../../utils/base-currency";
import type { CommandBarPickerRoute } from "../workflow/types";

/** The setting's name, as its command, its picker and the PF pane menu say it. */
export const BASE_CURRENCY_TITLE = "Base Currency";

let currencyNames: Intl.DisplayNames | null | undefined;

/** "Euro" for EUR, shown by its code and found by the filter; empty where the runtime has none. */
function currencyName(code: string): string {
  if (currencyNames === null) return "";
  try {
    currencyNames ??= new Intl.DisplayNames(["en"], { type: "currency" });
    const name = currencyNames.of(code);
    return name && name !== code ? name : "";
  } catch {
    // Intentional ignore: a runtime without currency names lists the codes alone.
    currencyNames = null;
    return "";
  }
}

/**
 * The currencies the picker offers: those the FX board carries rates for, but the offshore yuan (a market, not a
 * currency anyone keeps books in), and the one set now when it is a currency set elsewhere (`config set baseCurrency ISK`).
 */
function baseCurrencyChoices(current: string): string[] {
  const choices: string[] = FX_CURRENCIES.filter((code) => code !== "CNH");
  return choices.includes(current) || !("code" in readBaseCurrency(current)) ? choices : [current, ...choices];
}

/** The Base Currency picker: every currency it offers by code and name, the cursor on the one set now. */
export function buildBaseCurrencyPickerRoute(current: string): CommandBarPickerRoute {
  const codes = baseCurrencyChoices(current);
  return {
    kind: "picker",
    pickerId: "base-currency",
    title: BASE_CURRENCY_TITLE,
    query: "",
    selectedIdx: Math.max(0, codes.indexOf(current)),
    hoveredIdx: null,
    options: codes.map((code) => ({ id: code, label: code, name: currencyName(code), current: code === current })),
  };
}

/**
 * Sets the base currency to the code typed or picked, saves it and says so. Portfolio panes total in it at once.
 * False, the reason said, for what is no currency code, which changes nothing.
 */
export function applyBaseCurrency({
  dispatch,
  getState,
  notify,
  persistConfig,
  typed,
}: {
  dispatch: Dispatch<AppAction>;
  getState: () => AppState;
  notify: (body: string, options?: { type?: "info" | "success" | "error" }) => void;
  persistConfig: (nextConfig: AppState["config"]) => void;
  typed: string;
}): boolean {
  const current = getState().config;
  const result = withBaseCurrency(current, typed);
  if ("error" in result) {
    notify(result.error, { type: "error" });
    return false;
  }
  if (result.config !== current) {
    dispatch({ type: "SET_CONFIG", config: result.config });
    persistConfig(result.config);
  }
  notify(`${t(BASE_CURRENCY_TITLE)}: ${result.code}`, { type: "success" });
  return true;
}
