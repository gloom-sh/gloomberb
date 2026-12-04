import { registerCloudPromptUi, type CloudPromptUiProvider } from "../../cloud-ui";
import { CloudInlineAuthActions, CloudProWall, CloudSignInWall } from "./auth-actions";
import { chatController } from "./chat/controller";
import { openBillingPortal, openCloudPlan, openCloudUpgradeUrlImpl, registerCloudUpgradeOpener, runCloudUpgrade } from "./cloud-upgrade";

const cloudPromptUiProvider: CloudPromptUiProvider = {
  SignInWall: CloudSignInWall,
  ProWall: CloudProWall,
  InlineAuthActions: CloudInlineAuthActions,
  runUpgrade: runCloudUpgrade,
  registerOpener: registerCloudUpgradeOpener,
  openUpgradeUrl: openCloudUpgradeUrlImpl,
  openBillingPortal,
  openPlan: openCloudPlan,
  refreshChatSession: () => chatController.refreshSession(),
};

/** Registers Gloom Cloud's prompt, auth-wall, and checkout UI into the host bridge. */
export function registerBuiltinCloudPromptUi(): () => void {
  return registerCloudPromptUi(cloudPromptUiProvider);
}
