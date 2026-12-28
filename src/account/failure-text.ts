import { t } from "../i18n";
import { errorMessage } from "../utils/errors";
import { wasUnanswered } from "../utils/network-failure";

/**
 * What a failed account request says: the server's own words when it answered with some, else `fallback`. When no
 * answer came it says so: the error's words are then the connection's, for a log and not for a person.
 */
export function accountFailureText(error: unknown, fallback: string): string {
  if (wasUnanswered(error)) return t("Gloom did not answer. Check your connection and try again.");
  return errorMessage(error, fallback);
}
