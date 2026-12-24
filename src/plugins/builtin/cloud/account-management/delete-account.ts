import { accountFailureText } from "../../../../account/failure-text";
import { ApiRequestError } from "../../../../api-client/errors";
import { t } from "../../../../i18n";

/** What a refused account delete asks for. */
function deleteAccountRefusal(error: unknown): "password" | "log_in" | null {
  if (!(error instanceof ApiRequestError) || error.status !== 403) return null;
  const confirm = error.details?.confirm;
  return confirm === "password" || confirm === "log_in" ? confirm : null;
}

/** How an account with no password gets a fresh sign-in. */
const DELETE_ACCOUNT_LOG_IN_AGAIN =
  "To delete your account, sign out of gloom.sh in your browser and back in, then log out here and back in.";

type DeleteAccountMessage = { tone: "info" | "success" | "error"; text: string };

export interface DeleteAccountSteps {
  /** Deletes the account, with the password when one is given. */
  remove: (password?: string) => Promise<void>;
  /**
   * Asks for the password. `submit` deletes with it; it throws, with the
   * server's message, to keep asking (a wrong password, too many tries).
   */
  askPassword: (submit: (password: string) => Promise<void>) => void;
  /** The account is gone: what the pane shows and clears. */
  deleted: () => Promise<void>;
  setBusy: (busy: boolean) => void;
  setMessage: (message: DeleteAccountMessage | null) => void;
}

/** Deletes the account as the account pane does, once the user confirmed. */
export async function deleteAccountConfirmingSession(steps: DeleteAccountSteps): Promise<void> {
  const logInAgain = (): DeleteAccountMessage => ({ tone: "error", text: t(DELETE_ACCOUNT_LOG_IN_AGAIN) });
  steps.setBusy(true);
  steps.setMessage({ tone: "info", text: t("Deleting account...") });
  let refusal: ReturnType<typeof deleteAccountRefusal> = null;
  try {
    await steps.remove();
    await steps.deleted();
  } catch (error) {
    refusal = deleteAccountRefusal(error);
    steps.setMessage(refusal === "password"
      ? null
      : refusal === "log_in"
        ? logInAgain()
        : { tone: "error", text: accountFailureText(error, t("Failed to delete account.")) });
  } finally {
    steps.setBusy(false);
  }
  if (refusal !== "password") return;
  steps.askPassword(async (password) => {
    steps.setBusy(true);
    try {
      await steps.remove(password);
      await steps.deleted();
    } catch (error) {
      if (deleteAccountRefusal(error) === "log_in") steps.setMessage(logInAgain());
      throw error;
    } finally {
      steps.setBusy(false);
    }
  });
}
