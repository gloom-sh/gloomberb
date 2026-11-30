import { expect, test } from "bun:test";
import { createRemoteUiRegistry, type RemoteUiNodeRegistration } from "../remote/semantic-tree";
import { semanticTableFor } from "./rendered-table-rows";

// `fn DES OPTU --statement leverage` on an empty profile: DES opened on Revenue while the statements loaded, then on
// Statements, and kept Revenue mounted behind it. The capture printed Revenue's headers and its Pro preview notice
// over the Leverage rows.
const REVENUE_COLUMNS = [
  { id: "label", label: "Product" },
  { id: "trend", label: "Q4 2023 – Q3 2026" },
  { id: "revenue", label: "Q3 2026" },
  { id: "ttm", label: "TTM" },
  { id: "share", label: "% Total" },
  { id: "yoy", label: "YoY" },
];
const LEVERAGE_COLUMNS = [
  { id: "label", label: "Ratio" },
  { id: "p0", label: "TTM Q3 FY26" },
  { id: "p1", label: "FY2025" },
  { id: "p2", label: "FY2024" },
  { id: "p3", label: "FY2023" },
  { id: "p4", label: "FY2022" },
];

function table(columns: typeof REVENUE_COLUMNS, hidden = false): RemoteUiNodeRegistration {
  return { role: "table", label: "Data table", hidden, getMetadata: () => ({ columns, rowCount: 4 }) };
}

test("a rendered view reads the tab on screen, not one kept mounted behind it", () => {
  const registry = createRemoteUiRegistry();
  // Revenue registered first, as it mounted first.
  registry.register("ui:revenue-notice", {
    role: "report-notice",
    label: "Revenue preview",
    hidden: true,
    getMetadata: () => ({ text: "Preview: 5 rows held back (Gloom Pro).", key: "lockedRows", value: 5 }),
  });
  registry.register("ui:revenue-table", table(REVENUE_COLUMNS, true));
  registry.register("ui:leverage-table", table(LEVERAGE_COLUMNS));

  const tree = registry.snapshot();
  expect(tree.map((node) => node.id)).toEqual(["ui:leverage-table"]);
  expect(registry.snapshotRole?.("report-notice")).toEqual([]);
  expect(registry.detail("ui:revenue-table")).toBeNull();

  // Even with the hidden table in the tree, the drawn table reads its own node, never the one at its index.
  const everyTable = [
    { id: "ui:revenue-table", metadata: { columns: REVENUE_COLUMNS } },
    { id: "ui:leverage-table", metadata: { columns: LEVERAGE_COLUMNS } },
  ];
  expect(semanticTableFor("ui:leverage-table", 0, everyTable)?.metadata.columns.map((column) => column.label))
    .toEqual(["Ratio", "TTM Q3 FY26", "FY2025", "FY2024", "FY2023", "FY2022"]);
  // A drawn table whose node is not in the tree reads its own headers.
  expect(semanticTableFor("ui:gone", 0, everyTable)).toBeNull();
});
