import { t, tf } from "../../../../i18n";
import { CLOUD_PLAN_KEY } from "../../../cloud-ui";
import {
  useEffect,
  useState,
} from "react";
import { truncateWithEllipsis } from "../../../../utils/text-wrap";
import { getCurrentPluginTarget } from "../../../current-target";
import { getSharedRegistry } from "../../../registry";
import {
  type ASKGErrorState,
} from "./model";
import { logFailure } from "../../../../utils/log-failure";
import { functionsForQuestion, type FunctionForQuestion } from "../../../../cli/pane-functions/catalog";
import { ASKG_QUESTION_FUNCTIONS } from "./lock-note";
import { asksForExport } from "../../../../cli/known-gaps";

/** The daily allowance is news only once it runs low. */
export const LOW_QUOTA = 20;

export function remainingQuestions(count: number): string {
  if (count === 0) return t("No questions left today");
  return count === 1 ? t("1 question left today") : tf("{count} questions left today", { count });
}

/** What unlocks Ask Gloom: a free account with a verified email; a paid plan only changes the model. */
const ASKG_WALL_HINT = "Free with a verified Gloom account.";

/** The AI that runs on the reader's own provider key instead: AGENT, from the BYOK AI plugin, which typing AGENT installs. The browser app installs none. */
const ASKG_WALL_OWN_KEY = "Or use your own AI provider key: AGENT, from the BYOK AI plugin.";

/** Where a pane's rows go to a spreadsheet, for a question that asks for one. */
const ASKG_WALL_EXPORT = "To export, open the pane and pick Export CSV in its ... menu.";

/**
 * The wall's hint, the routes `fn ASKG`'s note gives (`askgLockNote`): the account, the AI on the
 * reader's own key, and what answers without AI.
 */
export function askgWallHint(found: readonly FunctionForQuestion[], commandBarKey: string, question: string | null): string {
  const withoutAi = found.length > 0
    ? tf("You can also explore {functions}.", {
      functions: found.map((entry) => `${entry.input ?? entry.code} ${t(entry.label)}`).join(", "),
    })
    : tf("Without AI, type a topic in the command bar{shortcut} to find its function.", {
      shortcut: commandBarKey ? ` (${commandBarKey})` : "",
    });
  // A question that asks for a file ("export ... to a spreadsheet") is told where every pane writes one.
  const exporting = question && asksForExport(question) ? ` ${t(ASKG_WALL_EXPORT)}` : "";
  const queued = question ? `“${truncateWithEllipsis(question.replace(/\s+/g, " "), 160)}”\n` : "";
  const ownKey = getCurrentPluginTarget() === "web" ? "" : ` ${t(ASKG_WALL_OWN_KEY)}`;
  return `${queued}${t(ASKG_WALL_HINT)}${ownKey} ${withoutAi}${exporting}`;
}

/** The functions the catalog finds for a question asked behind the sign-in wall (`functionsForQuestion`); none without one. */
export function useWallQuestionFunctions(question: string | null): FunctionForQuestion[] {
  const [found, setFound] = useState<FunctionForQuestion[]>([]);
  useEffect(() => {
    const registry = getSharedRegistry();
    if (!question || !registry) {
      setFound([]);
      return;
    }
    let live = true;
    functionsForQuestion(registry, question, ASKG_QUESTION_FUNCTIONS).then((entries) => {
      if (live) setFound(entries);
    }, logFailure("askg.pane", "Find the functions for a question failed"));
    return () => {
      live = false;
    };
  }, [question]);
  return found;
}

/** Upgrade from a Pro-only answer, on the key every Pro prompt uses. */
export const UPGRADE_KEY = CLOUD_PLAN_KEY;

/** A daily cap on the standard tier, which Pro's higher limit lifts. */
export function upgradeLiftsCap(error: ASKGErrorState): boolean {
  return error.code === "daily_turn_cap" && error.tier === "standard";
}
