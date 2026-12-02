/// <reference path="../../src/renderers/dom/css.d.ts" />
import "../../src/renderers/browser/main";
import { listExternalPlugins } from "../../src/plugins/external-runtime";
import { getSharedRegistry } from "../../src/plugins/registry/shared";
import { researchTabOwner } from "./research-tab-owner";

Object.assign(window, {
  __gloomAuditResearchTabOwner(scope: string, paneId: string) {
    const active = document.querySelector(scope)?.querySelector('[data-gloom-role="pane-header-tabs"] [role="tab"][aria-selected="true"]');
    const owner = researchTabOwner(paneId, active?.getAttribute("data-tab-value"), (id) => getSharedRegistry()?.getTickerResearchTabPluginId(id));
    return listExternalPlugins().some((entry) => entry.plugin.id === owner) ? owner : undefined;
  },
});
