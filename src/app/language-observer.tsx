import { useEffect } from "react";
import { applyLanguageFromConfig, setDisabledTranslationPlugins } from "../i18n";
import { useAppSelector } from "../state/app/context";
import { setReaderClockZone } from "../utils/utc-time";

/**
 * Applies the reader's language and clock (`config set timezone`) as they
 * change, a `gloom config` run beside the app included: news times, their
 * TIME header and a footer's saved time follow the zone at once. Each entry
 * point applies both before the first frame.
 */
export function AppLocaleConfigObserver() {
  const language = useAppSelector((state) => state.config.language);
  const disabledPlugins = useAppSelector((state) => state.config.disabledPlugins);
  const timezone = useAppSelector((state) => state.config.timezone);

  useEffect(() => {
    applyLanguageFromConfig({ language });
  }, [language]);

  useEffect(() => {
    setDisabledTranslationPlugins(disabledPlugins);
  }, [disabledPlugins]);

  useEffect(() => {
    setReaderClockZone(timezone);
  }, [timezone]);

  return null;
}
