import { useMemo } from "react";
import { useAppLanguage } from "../../../../i18n/react";
import { Button } from "../../../../components";
import { useAppSelector } from "../../../../state/app/context";
import { openPluginCommandForm, pluginCommandAvailable } from "../../../../ui/context-menu";
import { getSharedRegistry } from "../../../registry/shared";
import { ALERT_STARTER_COMMANDS, alertStarters, type AlertStarterKind } from "./starters";

/** Beside an empty list's Add button, a few of the user's own names, each opening its form filled in with that listing. */
export function AlertStarterButtons({ kind }: { kind: AlertStarterKind }) {
  const language = useAppLanguage();
  const tickers = useAppSelector((state) => state.tickers);
  const portfolios = useAppSelector((state) => state.config.portfolios);
  const watchlists = useAppSelector((state) => state.config.watchlists);
  const disabledPlugins = useAppSelector((state) => state.config.disabledPlugins);
  const setupDone = useAppSelector((state) => state.config.onboardingComplete === true && !state.config.onboardingProgress);
  const commandId = ALERT_STARTER_COMMANDS[kind];
  const starters = useMemo(() => {
    const registry = getSharedRegistry();
    if (!setupDone || !registry || !pluginCommandAvailable(registry, commandId, disabledPlugins)) return [];
    return alertStarters(kind, { portfolios, watchlists }, tickers.values());
    // The labels are written in the app's language, which can change while the list is open.
  }, [commandId, disabledPlugins, kind, language, portfolios, setupDone, tickers, watchlists]);
  return (
    <>
      {starters.map((starter) => (
        <Button
          key={starter.key}
          label={starter.label}
          displayLabel={starter.text}
          compact
          onPress={() => {
            const registry = getSharedRegistry();
            if (registry) openPluginCommandForm(commandId, starter.values, registry);
          }}
        />
      ))}
    </>
  );
}
