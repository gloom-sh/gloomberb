import type { PaneLock } from "../../../../types/plugin";
import { isExtractedPluginInstalled } from "../../../extracted-plugins";
import { proLockNote, type FreeRoute, type ProLock } from "../../shared/pro-lock-note";

interface HiringPreviewCheck {
  evidence?: unknown[];
  series?: unknown[];
  functions?: unknown[];
}

const ALT_DATA_PLUGIN_DIR = "gloom-alt-data";
const ALT_DATA_INSTALL_CMD = "gloom install gloom-sh/gloom-alt-data";

/** HIRE's preview, for a company whose careers system it reads. */
const HIRE_ROUTE: FreeRoute = {
  text: (ticker, company) => isExtractedPluginInstalled(ALT_DATA_PLUGIN_DIR)
    ? `gloom fn HIRE ${ticker} previews ${company}'s hiring with its latest roles, without the full history.`
    : `${ALT_DATA_INSTALL_CMD} adds HIRE, which previews ${company}'s hiring with its latest roles, without the full history (then run gloom fn HIRE ${ticker}).`,
  wall: () => isExtractedPluginInstalled(ALT_DATA_PLUGIN_DIR)
    ? "HIRE previews hiring with the latest roles"
    : `install ${ALT_DATA_PLUGIN_DIR} for HIRE, which previews hiring with the latest roles`,
  answers: async (symbol, context) => {
    const data = await context.apiClient.requestJson<HiringPreviewCheck>(
      `/cloud/hiring/${encodeURIComponent(symbol)}`,
      context.signal ? { signal: context.signal } : undefined,
    );
    return (data.evidence?.length ?? 0) + (data.series?.length ?? 0) + (data.functions?.length ?? 0) > 0;
  },
};

export const JOBS_LOCK: ProLock = {
  token: "JOBS",
  argument: "optional",
  does: "it reads each company's careers system into open roles, hiring pace and the mix by function and country",
  shows: "it",
  free: [HIRE_ROUTE],
};

export function jobsLockNote(lock: PaneLock): Promise<string> {
  return proLockNote(lock, JOBS_LOCK);
}
