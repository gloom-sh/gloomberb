/// <reference path="../../src/renderers/dom/css.d.ts" />
import "../../src/renderers/browser/main";
import { getSharedRegistry } from "../../src/plugins/registry/shared";
import { researchTabOwner } from "./research-tab-owner";

Object.assign(window, {
  __gloomAuditResearchTabOwner(scope: string, paneId: string) {
    const active = document.querySelector(scope)?.querySelector('[data-gloom-role="pane-header-tabs"] [role="tab"][aria-selected="true"]');
    return researchTabOwner(paneId, active?.getAttribute("data-tab-value"), (id) => getSharedRegistry()?.getTickerResearchTabPluginId(id));
  },
});
