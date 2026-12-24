import type { PaneSettingsDef, TickerResearchTabProps } from "../../../../types/plugin";
import { useAppLanguage } from "../../../../i18n/react";
import type { PluginModule } from "../../plugin-module";
import { holdsActiveTicker } from "../../../../shares/pane-image";
import { createTickerSurfacePaneTemplate } from "../../shared/ticker-surface";
import type { OptionsViewProps } from "./types";
import { OptionsView } from "./view";
import { isKnownMutualFund } from "../../../../tickers/instrument-kind";
import { readOptionExpiration } from "../../../../utils/option-expiry";
import { OPTIONS_REPORT_OPTIONS, optionsHeadless } from "./headless";

/** The registered chain shows IV rank; isolated view renders stay offline. */
function OptionsPane(props: OptionsViewProps) {
  useAppLanguage();
  return <OptionsView {...props} ivRank />;
}

/** The research tab strip keeps h/l and the arrows, so the chain steps expiries with [ and ]. */
function OptionsResearchTab({ width, height, focused }: TickerResearchTabProps) {
  useAppLanguage();
  return <OptionsView width={width} height={height} focused={focused} ivRank nestedInTabs />;
}
import {
  LIVE_STREAMING_QUICK_SETTING,
  withLiveStreamingSetting,
} from "../../../../state/hooks/live-streaming";
import { OPTION_FIELD_DEFS, resolveOptionFieldIds } from "./table";
import {
  STRIKE_WINDOW_PRESETS,
  STRIKE_WINDOW_SETTING,
  resolveStrikeWindow,
  strikeWindowValue,
} from "./strike-window";
import {
  optionFieldDescription,
  optionFieldLabel,
  optionStrikeShortLabel,
  optionsText,
} from "./display";

function optionsSettings(settings: Record<string, unknown>): PaneSettingsDef {
  const strikeWindow = resolveStrikeWindow(settings[STRIKE_WINDOW_SETTING]);
  const strikeWindowText = strikeWindowValue(strikeWindow);
  const strikeWindowOptions = STRIKE_WINDOW_PRESETS.map(({ value, label, description }) => ({
    value,
    label: optionsText(label),
    description: optionsText(description),
  }));
  return {
    title: optionsText("Options Settings"),
    values: {
      optionColumnIds: resolveOptionFieldIds(settings.optionColumnIds),
      [STRIKE_WINDOW_SETTING]: strikeWindowText,
    },
    fields: [
      {
        key: STRIKE_WINDOW_SETTING,
        label: optionsText("Strikes"),
        description: optionsText("Which strikes the chain lists: all of them, a count either side of the money, or those whose call or put delta falls in a band."),
        type: "select",
        // A window typed on the command line that no preset matches stays selectable.
        options: strikeWindowOptions.some((option) => option.value === strikeWindowText) ? strikeWindowOptions
          : [...strikeWindowOptions, {
            value: strikeWindowText,
            label: optionStrikeShortLabel(strikeWindow),
            description: optionsText("Set from the command line."),
          }],
      },
      {
        key: "optionColumnIds",
        label: optionsText("Columns"),
        description: optionsText("Choose and order the fields mirrored around the strike. Cost % of spot shows on the put side only."),
        type: "ordered-multi-select",
        options: OPTION_FIELD_DEFS.map((field) => ({
          value: field.id,
          label: optionFieldLabel(field),
          description: optionFieldDescription(field),
        })),
      },
      {
        key: "chainRefreshMinutes",
        label: optionsText("Chain refresh"),
        description: optionsText("How often the whole chain snapshot is refetched. Quotes for visible strikes stream separately."),
        type: "select",
        options: [
          { value: "1", label: optionsText("Every minute") },
          { value: "5", label: optionsText("Every 5 minutes") },
          { value: "10", label: optionsText("Every 10 minutes") },
          { value: "30", label: optionsText("Every 30 minutes") },
        ],
      },
    ],
  };
}

export const optionsModule: PluginModule = {
  panes: [
    {
      id: "options",
      name: "Options",
      icon: "O",
      component: OptionsPane,
      headless: optionsHeadless,
      defaultPosition: "right",
      shareItem: { ticker: true },
      tickerFollower: true,
      // An option the person holds shows their position.
      personalData: (context) => (holdsActiveTicker(context) ? "holdings" : null),
      defaultMode: "floating",
      defaultFloatingSize: { width: 112, height: 28 },
      quickSettings: [LIVE_STREAMING_QUICK_SETTING],
      settings: (context) => withLiveStreamingSetting(optionsSettings(context.settings), context.settings),
      tableExport: true,
      reportOptions: OPTIONS_REPORT_OPTIONS,
    },
  ],

  paneTemplates: [
    createTickerSurfacePaneTemplate({
      id: "options-pane",
      paneId: "options",
      label: "Options",
      description: "Options chain for the selected ticker. For adjusted contracts, run gloom options TICKER --adjusted.",
      // Where a put seller picks the strike; CSP and OSA own the exact put-selling phrases and rank first on them.
      keywords: ["options", "chain", "calls", "puts", "omon", "cash-secured puts", "selling puts", "short-put strikes", "csp strikes", "wheel strikes"],
      shortcut: "OMON",
      shortcutAliases: ["OPTIONS"],
      settings: (_symbol, _context, options) => {
        const expiration = readOptionExpiration(options?.values?.expiration);
        return expiration == null ? {} : { expiration, expirationTargetKey: null };
      },
      publicShare: true,
    }),
  ],

  setup(ctx) {
    ctx.registerTickerResearchTab({
      id: "options",
      name: "Options",
      order: 35,
      component: OptionsResearchTab,
      instruments: ["equity", "fund", "index", "crypto", "option"],
      isVisible: ({ ticker, financials, hasOptionsChain }) => hasOptionsChain && !isKnownMutualFund(ticker, financials),
    });
  },
};
