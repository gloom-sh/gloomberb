import { useMemo } from "react";
import { Button } from "../../../components";
import { useAppSelector } from "../../../state/app/context";
import { openPluginCommandForm, pluginCommandAvailable } from "../../../ui/context-menu";
import { getSharedRegistry } from "../../registry/shared";
import { ALERT_STARTER_COMMANDS, alertStarters, type AlertStarterKind } from "./starters";

/**
 * Beside an empty list's Add button, a few of the user's own names, each
 * opening its form filled in with that listing; nothing is added until the
 * form is sent. Once setup is done only (setup has its own ways in), and only
 * while the form's command is there and its plugin on. With no followed name
 * the list stays as it was. Each is in the pane menu, as every empty-state
 * button is; the Add button before them keeps Enter.
 */
export function AlertStarterButtons({ kind }: { kind: AlertStarterKind }) {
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
  }, [commandId, disabledPlugins, kind, portfolios, setupDone, tickers, watchlists]);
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
