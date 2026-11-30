import { expect, test } from "bun:test";
import { groupTickerResearchTabs, tickerResearchGroupView } from "./research-groups";

const tab = (id: string, name: string, order: number) => ({ id, name, order });

// A signed-out DES opened Notes on Thesis, a sign-in wall where Enter opens the sign-up form, with the free
// Notebook one choice away.
test("a group opens on its remembered view, Chart never on Trade, and Notes on its Notebook without an account", () => {
  const groups = groupTickerResearchTabs([
    tab("overview", "Overview", 0), tab("chart", "Chart", 1), tab("broker-trade", "Trade", 2),
    tab("notes", "Notebook", 90), tab("thesis", "Thesis", 89), tab("plugin-tab", "Plugin", 95),
  ]);
  expect(groups.map((group) => [group.id, group.views.map((view) => view.id)])).toEqual([
    ["overview", ["overview"]], ["chart", ["chart", "broker-trade"]], ["notes", ["thesis", "notes"]], ["tab:plugin-tab", ["plugin-tab"]],
  ]);
  const [, chart, notes] = groups;
  expect(tickerResearchGroupView(chart!, "broker-trade")).toBe("chart");
  expect(tickerResearchGroupView(notes!, undefined)).toBe("thesis");
  expect(tickerResearchGroupView(notes!, undefined, false)).toBe("notes");
  // Thesis picked without an account is still where the group goes back to.
  expect(tickerResearchGroupView(notes!, "thesis", false)).toBe("thesis");
});
