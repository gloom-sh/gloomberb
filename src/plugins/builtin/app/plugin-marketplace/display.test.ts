import { describe, expect, test } from "bun:test";
import type { DataTableColumn } from "../../../../components";
import {
  displayInstallConsent,
  displayPackName,
  displayPackTagline,
  displayPluginFailure,
  displayPluginSection,
  displayPluginStatus,
  localizePluginColumns,
  pluginsText,
  type PluginActionFailure,
} from "./display";
import type { MarketplaceStatus } from "../../../marketplace/model";

const LANGS = ["en", "zh-TW", "es", "ja", "ko"] as const;

describe("plugin marketplace Simplified Chinese display", () => {
  test("status chips and sections localize only zh-CN", () => {
    const statuses: MarketplaceStatus[] = [
      { kind: "needs-gloomberb", text: "needs 2.1" },
      { kind: "needs-restart", text: "needs restart" },
      { kind: "duplicate", text: "duplicate" },
      { kind: "failed", text: "failed" },
      { kind: "unsupported", text: "not on web" },
      { kind: "unsupported", text: "desktop only" },
      { kind: "unsupported", text: "terminal only" },
      { kind: "unsupported", text: "unavailable here" },
      { kind: "errors", text: "errors (2)" },
      { kind: "needs-setup", text: "needs setup" },
      { kind: "enabled", text: "on" },
      { kind: "disabled", text: "off" },
    ];
    expect(statuses.map((status) => displayPluginStatus(status, "zh-CN"))).toEqual([
      "需要 2.1", "需要重启", "重复", "失败", "Web 端不可用", "仅桌面端", "仅终端", "此处不可用",
      "错误（2）", "需要设置", "开启", "关闭",
    ]);
    for (const language of LANGS) {
      expect(displayPluginStatus(statuses[4]!, language)).toBe("not on web");
      expect(displayPluginStatus(statuses[8]!, language)).toBe("errors (2)");
    }
    expect(displayPluginSection("installed", "zh-CN")).toBe("已安装");
    expect(displayPluginSection("elsewhere", "en")).toBe("Not available here");
  });

  test("starter pack names and taglines translate in zh-CN and stay raw elsewhere", () => {
    const pack = { id: "options-desk", name: "Options desk", tagline: "Chains, volatility, flow and earnings moves.", plugins: [] };
    expect(displayPackName(pack, "zh-CN")).toBe("期权交易台");
    expect(displayPackTagline(pack, "zh-CN")).toBe("期权链、波动率、期权流与财报行情。");
    expect(displayPackName(pack, "en")).toBe("Options desk");
    expect(displayPackTagline(pack, "es")).toBe("Chains, volatility, flow and earnings moves.");
  });

  test("install consent localizes skeleton copy but preserves name, repo, pin, hosts and errors", () => {
    const raw = {
      title: "Install Example?",
      body: [
        "Example runs with your full permissions. It is not sandboxed.",
        "Source: github.com/example/tool at v1.2.3 (abcdef1)",
        "Community plugin, not reviewed.",
        "Declares access to api.example.com, quotes.example.com.",
      ],
    };
    expect(displayInstallConsent(raw, "zh-CN")).toEqual({
      title: "安装 Example？",
      body: [
        "Example 以完整权限运行，未做沙箱隔离。",
        "来源：github.com/example/tool（版本 v1.2.3，提交 abcdef1）",
        "社区插件，未经审核。",
        "声明访问 api.example.com, quotes.example.com。",
      ],
    });
    expect(displayInstallConsent(raw, "es")).toEqual(raw);
  });

  test("plugin failures translate fixed templates and preserve raw errors and names", () => {
    const cases: Array<[PluginActionFailure, string]> = [
      [{ status: "install failed", reason: "network down", text: "Could not install Fixture: network down",
        message: { code: "install-failed", name: "Fixture", error: "network down" } },
        "无法安装 Fixture：network down"],
      [{ status: "load failed", reason: "boom", text: "Fixture installed but did not load: boom",
        message: { code: "installed-not-loaded", name: "Fixture", error: "boom" } },
        "Fixture 已安装但无法加载：boom"],
      [{ status: "update failed", reason: "denied", text: "Could not update Fixture: denied",
        message: { code: "update-failed", name: "Fixture", error: "denied" } },
        "无法更新 Fixture：denied"],
      [{ status: "update failed", reason: "corrupt", text: "Fixture updated but did not load: corrupt",
        message: { code: "updated-not-loaded", name: "Fixture", error: "corrupt" } },
        "Fixture 已更新但无法加载：corrupt"],
      [{ status: "remove failed", reason: "busy", text: "Could not remove Fixture: busy",
        message: { code: "remove-failed", name: "Fixture", error: "busy" } },
        "无法移除 Fixture：busy"],
      [{ status: "remove failed", reason: "Removal failed. Restart and try again.",
        text: "Could not remove Fixture. Removal failed. Restart and try again.",
        message: { code: "remove-failed-after-removal", name: "Fixture" } },
        "无法移除 Fixture。移除失败，请重启后重试。"],
    ];
    for (const [failure, text] of cases) {
      const shown = displayPluginFailure(failure, "zh-CN");
      expect(shown.text).toBe(text);
      if (failure.message?.code === "remove-failed-after-removal") {
        expect(shown.reason).toBe("移除失败。请重启后重试。");
      } else {
        expect(shown.reason).toBe(failure.reason);
      }
      expect(displayPluginFailure(failure, "en").text).toBe(failure.text);
    }
    expect(displayPluginFailure({
      status: "install failed", reason: "No reviewed commit available", text: "",
      message: { code: "install-failed", name: "Fixture", error: "No reviewed commit available" },
    }, "zh-CN").text).toBe("无法安装 Fixture：No reviewed commit available");
  });

  test("columns keep stable ids and raw labels outside zh-CN", () => {
    const columns: DataTableColumn[] = [
      { id: "name", label: "PLUGIN", width: 20, align: "left" as const },
      { id: "description", label: "DESCRIPTION", width: 30, align: "left" as const },
      { id: "status", label: "STATUS", width: 12, align: "left" as const },
    ];
    const shown = localizePluginColumns(columns, "zh-CN");
    expect(shown.map((column) => column.displayLabel)).toEqual(["插件", "描述", "状态"]);
    expect(shown.map((column) => [column.id, column.label])).toEqual(columns.map((column) => [column.id, column.label]));
    expect(localizePluginColumns(columns, "es")).toEqual(columns);
    expect(pluginsText("Install", "zh-CN")).toBe("安装");
    expect(pluginsText("Install", "en")).toBe("Install");
  });
});
