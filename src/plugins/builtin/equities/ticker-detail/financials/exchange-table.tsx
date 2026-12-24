import type { ReactNode } from "react";
import { DataTableView, ExternalLinkText, PaneLinkMenu, type DataTableColumn } from "../../../../../components";
import { colors } from "../../../../../theme/colors";
import type { TaiwanExchangeStatement } from "../../../../../types/financials";
import { Box, Text, useUiCapabilities } from "../../../../../ui";
import { formatDay } from "../../../../../utils/day-format";
import { formatTemplate } from "../../../../../i18n";
import { useAppLanguage } from "../../../../../i18n/react";
import { financialTemplate, financialText } from "./display";

const formatAmount = new Intl.NumberFormat("en-US", { maximumFractionDigits: 8 });

export function ExchangeStatementTable({
  focused, statement, width, queryBar,
}: {
  focused: boolean;
  statement: TaiwanExchangeStatement;
  width: number;
  queryBar: ReactNode;
}) {
  useAppLanguage();
  const { nativePaneChrome } = useUiCapabilities();
  const { currency, source } = statement;
  const periodTemplate = statement.kind === "income" ? "{months} months ended {date}" : "As of {date}";
  const period = financialTemplate(periodTemplate, { months: statement.months, date: formatDay(statement.periodEnd) });
  const publisher = source.venue === "TPEX" ? "TPEx" : "TWSE";
  const columns: DataTableColumn[] = [
    { id: "metric", label: "Metric", displayLabel: financialText("Metric"), width: Math.max(18, Math.min(42, width - 23)), align: "left" },
    { id: "value", label: currency, width: 21, align: "right" },
  ];
  return (
    <PaneLinkMenu>
      <DataTableView
        focused={focused}
        items={statement.figures}
        columns={columns}
        selection={{ kind: "none" }}
        sortColumnId={null}
        sortDirection="desc"
        emptyStateTitle={financialText("No exchange figures")}
        getItemKey={(row) => row.sourceLabel}
        columnReorder={false}
        renderCell={(row, column) => {
          if (column.id !== "metric") return { text: formatAmount.format(row.value), value: row.value };
          if (!row.perShare) return { text: row.label };
          // Exports and reports keep the filing's words; only the drawn cell follows the app language.
          const raw = `${row.label} (per share)`;
          return { text: financialTemplate("{label} (per share)", { label: row.label }), value: raw, reportText: raw };
        }}
        getExportMetadata={() => [
          ["Period", formatTemplate(periodTemplate, { months: statement.months, date: statement.periodEnd })],
          ["Currency", currency],
          ["Exchange export date", source.snapshotDate],
          ["Source", source.url],
        ]}
        resetScrollKey={`${statement.kind}:${statement.periodEnd}`}
        showHorizontalScrollbar
        rootBefore={<>
          {queryBar}
          <Box flexDirection="row" flexWrap="wrap" gap={1} paddingX={nativePaneChrome ? 0 : 1}>
            <Text fg={colors.textDim}>{period}</Text>
            <ExternalLinkText url={source.url} label={financialTemplate("{publisher} export {date}", { publisher, date: formatDay(source.snapshotDate) })} />
          </Box>
        </>}
      />
    </PaneLinkMenu>
  );
}
