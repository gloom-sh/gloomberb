/** A/B tests on an app install, by the random install id its usage counts carry. */
import { apiClient, type InstallExperimentAnswer, type InstallExperimentReport } from "./index";
import { VERSION } from "../version";
import { logFailure } from "../utils/log-failure";
import { usageInstall } from "../telemetry/usage-counts";
import { browserDoNotTrack } from "../telemetry/crash-reports-dom";

/** How long a change waits for its arm before the app goes on as it was. */
const ASSIGN_TIMEOUT_MS = 1_500;

type Report = (body: InstallExperimentReport, timeoutMs?: number) => Promise<InstallExperimentAnswer>;
type ReportEvent = { event: "experiment_assign" } | { event: "experiment_exposed"; variant: string };

const reportToApi: Report = (body, timeoutMs) => apiClient.reportInstallExperiment(body, timeoutMs);

/** Do Not Track, Global Privacy Control and automated browsers; the Usage setting is the install's (usageInstall). */
function installExperimentsAllowed(): boolean {
  try {
    return !browserDoNotTrack() && (typeof navigator === "undefined" || navigator.webdriver !== true);
  } catch {
    // Intentional ignore: an unreadable privacy signal sends nothing.
    return false;
  }
}

async function send(experiment: string, event: ReportEvent, report: Report, timeoutMs?: number): Promise<InstallExperimentAnswer | null> {
  if (!installExperimentsAllowed()) return null;
  const install = await usageInstall();
  if (!install) return null;
  const { installId, surface, os } = install;
  return report({ installId, surface, appVersion: VERSION, ...(os ? { os } : {}), experiment, ...event }, timeoutMs);
}

/** The arm to show, asked for when the change would show; null when this install is in no arm, or no answer came in time. */
export async function assignInstallExperiment<Arm extends string>(
  experiment: string,
  arms: readonly Arm[],
  report: Report = reportToApi,
): Promise<Arm | null> {
  try {
    const answer = await send(experiment, { event: "experiment_assign" }, report, ASSIGN_TIMEOUT_MS);
    return arms.find((arm) => answer?.accepted && arm === answer.variant) ?? null;
  } catch (error) {
    logFailure("install-experiments", "Install experiment assignment failed")(error);
    return null;
  }
}

/** Counts the install in the arm it went on with. */
export function confirmInstallExperiment(experiment: string, variant: string, report: Report = reportToApi): void {
  send(experiment, { event: "experiment_exposed", variant }, report)
    .catch(logFailure("install-experiments", "Install experiment exposure failed"));
}
