import { beforeEach } from "bun:test";
import { resetSeenPaneNoticesForTest } from "../components/pane-notice-seen";
import { resetListingIndexForTests } from "../tickers/search/listing-index";
import { resetOpeningTickerPanesForTests } from "../state/opening-ticker-panes";
import { resetCrashReporterForTests } from "../telemetry/crash-reports";
import { resetCloudPromptsForTests } from "../plugins/cloud-prompts";
import { resetCloudPromptUiForTests } from "../plugins/cloud-ui";
import { setCliAsciiLocaleOverride, setCliColorEnabledOverride, setCliPlainOverride, setCliWidthOverride } from "../utils/cli-output";

/** `bun test` runs every file in one process, so module state outlives the file that set it. */
beforeEach(() => {
  resetCrashReporterForTests();
  resetCloudPromptsForTests();
  resetCloudPromptUiForTests();
  resetSeenPaneNoticesForTest();
  resetListingIndexForTests();
  resetOpeningTickerPanesForTests();
  setCliAsciiLocaleOverride(null);
  setCliColorEnabledOverride(null);
  setCliPlainOverride(null);
  setCliWidthOverride(null);
});
