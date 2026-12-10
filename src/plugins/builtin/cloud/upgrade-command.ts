import { apiClient } from "../../../api-client";
import type { GloomPluginContext } from "../../../types/plugin";
import { requestAccountManagementTab } from "./account-management/navigation";
import { openCloudUpgradeUrl } from "../../cloud-ui";
import { resolvePlanAccess } from "../../../api-client/plan-access";
import { requestAuthDialog } from "../../../account/auth-dialog";

export function registerCloudUpgradeCommand(ctx: GloomPluginContext): void {
  ctx.registerCommand({
    id: "cloud-upgrade",
    label: "Upgrade",
    description: "Real-time market data, real-time news, and X data",
    keywords: ["upgrade", "plus", "pro", "pricing", "plan", "billing", "subscribe", "trial", "real-time"],
    category: "config",
    shortcut: "UPGRADE",
    // Paying subscribers have nothing to upgrade to; trial accounts still do.
    hidden: () => resolvePlanAccess(apiClient.getCurrentUser()).isPayingPro,
    execute: () => {
      const openUpgrade = () => {
        // The command names no function, so the sheet opens on Plus, the cheaper plan, with Pro beside it.
        if (openCloudUpgradeUrl("command", "plus")) return;
        // No renderer-backed opener yet: fall back to the in-app billing surface.
        requestAccountManagementTab("pro");
        ctx.showPane("account-management");
      };
      if (!apiClient.isSignedIn()) {
        // Upgrading needs an account first; continue to checkout once signed in.
        if (!requestAuthDialog({ mode: "signup", placement: "upgrade-command", onSignedIn: openUpgrade, checkout: true })) {
          ctx.openCommandBar("Sign Up");
        }
        return;
      }
      openUpgrade();
    },
  });
}
