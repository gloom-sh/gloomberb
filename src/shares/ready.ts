import { requestAuthDialog } from "../account/auth-dialog";
import { accountFailureText } from "../account/failure-text";
import { apiClient } from "../api-client";
import type { AppNotificationRequest } from "../types/plugin";

type Notify = (notification: AppNotificationRequest) => unknown;

/** Whether the account can make a share link or post to chat now. */
export function readyToShare(notify: Notify, retry: () => void, purpose: string): boolean {
  if (!apiClient.isSignedIn()) {
    notify({
      body: `Sign in to ${purpose}.`,
      type: "info",
      action: { label: "Sign in", onClick: () => { requestAuthDialog({ placement: "share", onSignedIn: retry }); } },
    });
    return false;
  }
  if (!apiClient.isVerified()) {
    notify({
      body: `Verify your email to ${purpose}.`,
      type: "info",
      action: {
        label: "Resend link",
        onClick: () => {
          void apiClient.sendVerification()
            .then(() => notify({ body: "Verification link sent.", type: "success" }))
            .catch((error) => notify({ body: accountFailureText(error, "Couldn't send the email. Try again."), type: "error" }));
        },
      },
    });
    return false;
  }
  return true;
}
