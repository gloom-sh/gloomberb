import { expect, test } from "bun:test";
import { groupTickerResearchTabs, researchTabChoices, tickerResearchGroupView } from "./research-groups";
import { matchOptionChoice } from "../../../utils/option-choice";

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

// `fn DES D05:SGX --tab zz` opened a browser for 5 s before saying no tab had that name.
test("--tab is checked against every view, group and former name before a pane opens", () => {
  const choices = researchTabChoices([tab("overview", "Overview", 0), tab("analyst-research", "Coverage", 20), tab("risk-factors", "Risks", 50)]);
  for (const typed of ["overview", "Coverage", "analyst", "risk factors", "Risks", "Ownership", "dividends"]) {
    expect(matchOptionChoice(choices, typed)).toBeDefined();
  }
  expect(matchOptionChoice(choices, "__list__")).toBeUndefined();
});
