import { apiClient } from "../../../api-client";
import type { GloomPluginContext } from "../../../types/plugin";
import { requestAccountManagementTab } from "./account-management/navigation";
import { openCloudUpgradeUrl } from "../../cloud-ui";
import { resolvePlanAccess } from "../../../api-client/plan-access";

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
      // Use the same signed-out plan preview and continuation as a delay mark.
      if (openCloudUpgradeUrl("command", "plus")) return;
      // No renderer-backed opener yet: fall back to the in-app billing surface.
      requestAccountManagementTab("pro");
      ctx.showPane("account-management");
    },
  });
}
