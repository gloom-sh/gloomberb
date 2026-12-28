import { beforeEach } from "bun:test";
import { resetSeenPaneNoticesForTest } from "../components/pane-notice-seen";
import { createTimerFrameDriver, installMarketDataFrameDriver } from "../market-data/frame-scheduler";
import { resetListingIndexForTests } from "../tickers/search/listing-index";
import { resetOpeningTickerPanesForTests } from "../state/opening-ticker-panes";
import { resetCrashReporterForTests } from "../telemetry/crash-reports";
import { resetCloudSwitchForTests } from "../api-client/cloud-switch";
import { resetCloudPromptsForTests } from "../plugins/cloud-prompts";
import { resetCloudPromptUiForTests } from "../plugins/cloud-ui";
import { setCliAsciiLocaleOverride, setCliColorEnabledOverride, setCliPlainOverride, setCliRedUp, setCliWidthOverride } from "../utils/cli-output";
import { setClockHeaderCheckForTests, setReaderClockZone } from "../utils/utc-time";

// Every text table a test draws checks that a column headed in UTC prints UTC, not the reader's clock.
setClockHeaderCheckForTests(true);

/** `bun test` runs every file in one process, so module state outlives the file that set it. */
beforeEach(() => {
  resetCrashReporterForTests();
  resetCloudSwitchForTests();
  resetCloudPromptsForTests();
  resetCloudPromptUiForTests();
  resetSeenPaneNoticesForTest();
  resetListingIndexForTests();
  resetOpeningTickerPanesForTests();
  // Drawing a terminal frame leaves its four-a-second clock installed; data tests expect every tick at once.
  installMarketDataFrameDriver(createTimerFrameDriver(0));
  setCliAsciiLocaleOverride(null);
  setCliColorEnabledOverride(null);
  setCliRedUp(false);
  setCliPlainOverride(null);
  setCliWidthOverride(null);
  // A test that set the timezone setting leaves it on: every test starts on the host's zone.
  setReaderClockZone(null);
});
