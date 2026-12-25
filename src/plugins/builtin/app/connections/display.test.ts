import { describe, expect, test } from "bun:test";
import type { DataTableColumn } from "../../../../components";
import { connectionKindLabel, connectionSocketLabel, connectionStatusLabel, localizeConnectionColumns } from "./display";

describe("connection health display", () => {
  test("status and kind labels translate only in zh-CN", () => {
    expect(connectionKindLabel("asset-data", "zh-CN")).toBe("行情数据");
    expect(connectionKindLabel("news", "zh-CN")).toBe("新闻");
    expect(connectionStatusLabel("connected", "zh-CN")).toBe("已连接");
    expect(connectionStatusLabel("connecting", "zh-CN")).toBe("连接中");
    expect(connectionSocketLabel("open", "zh-CN")).toBe("已打开");
    expect(connectionSocketLabel("closed", "zh-CN")).toBe("已关闭");
    expect(connectionKindLabel("asset-data", "es")).toBe("Market data");
    expect(connectionStatusLabel("connected", "ja")).toBe("Connected");
  });

  test("columns keep ids, widths and raw labels while adding zh-CN display labels", () => {
    const columns: DataTableColumn[] = [
      { id: "service", label: "SERVICE", width: 16, align: "left" as const },
      { id: "status", label: "STATUS", width: 13, align: "left" as const },
      { id: "last", label: "LAST", width: 9, align: "right" as const },
    ];
    const shown = localizeConnectionColumns(columns, "zh-CN");
    expect(shown.map((column) => column.displayLabel)).toEqual(["服务", "状态", "最近"]);
    expect(shown.map((column) => [column.id, column.label, column.width])).toEqual(
      columns.map((column) => [column.id, column.label, column.width]),
    );
    expect(localizeConnectionColumns(columns, "zh-TW")).toEqual(columns);
  });
});
