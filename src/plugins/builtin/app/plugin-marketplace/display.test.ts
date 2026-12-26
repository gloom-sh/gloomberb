import { expect, test } from "bun:test";
import { installConsent, type MarketplaceStatus } from "../../../marketplace/model";
import { displayInstallConsent, displayPluginFailure, displayPluginStatus, pluginsHint, type PluginActionFailure } from "./display";

const OTHERS = ["en", "zh-TW", "es", "ja", "ko"] as const;

test("the install dialog says in Chinese what it says in English, with the name, repository, commit and hosts as they are", () => {
  const plugin = { name: "Example", tier: "community" as const, hosts: ["api.example.com", "quotes.example.com"], repo: "example/tool" };
  for (const resolved of [undefined, { ref: "v1.2.3", commit: "abcdef1234567890abcdef1234567890abcdef12" }]) {
    const consent = installConsent(plugin, resolved);
    const shown = displayInstallConsent(consent, plugin.name, "zh-CN");
    expect(shown.title).toBe("安装 Example？");
    expect(shown.body[0]).toBe("Example 以你的全部权限运行，没有沙箱隔离。");
    // No line is left in English, and none loses what it names.
    consent.body.forEach((line, index) => {
      expect(shown.body[index]).toMatch(/[\u4e00-\u9fff]/);
      for (const fact of line.match(/github\.com\/\S+|[0-9a-f]{7,}|[a-z]+\.example\.com/g) ?? []) expect(shown.body[index]).toContain(fact.replace(/[.,)]$/, ""));
    });
    for (const language of OTHERS) expect(displayInstallConsent(consent, plugin.name, language)).toEqual({ title: consent.title, body: [...consent.body] });
  }
});

test("a failed install, update or removal keeps the source's own reason", () => {
  const failure = (message: PluginActionFailure["message"], reason: string, text: string): PluginActionFailure => ({ status: "failed", reason, text, message });
  const cases: Array<[PluginActionFailure, reason: string, text: string]> = [
    [failure({ code: "install-failed", name: "Settings", error: "Rate limited. Try again in a moment." },
      "Rate limited. Try again in a moment.", "Could not install Settings: Rate limited. Try again in a moment."),
      "Rate limited. Try again in a moment.", "无法安装 Settings：Rate limited. Try again in a moment."],
    [failure({ code: "install-failed", name: "Fixture", error: "network down" }, "network down", "Could not install Fixture: network down"),
      "network down", "无法安装 Fixture：network down"],
    [failure({ code: "installed-not-loaded", name: "Fixture", error: "boom" }, "boom", "Fixture installed but did not load: boom"),
      "boom", "Fixture 已安装，但未能加载：boom"],
    [failure({ code: "update-failed", name: "Fixture", error: "socket hang up" }, "socket hang up", "Could not update Fixture: socket hang up"),
      "socket hang up", "无法更新 Fixture：socket hang up"],
    [failure({ code: "needs-gloom", name: "Fixture", required: "9.9.9" }, "Needs Gloom 9.9.9. Update Gloom first.", "Fixture needs Gloom 9.9.9. Update Gloom first."),
      "需要 Gloom 9.9.9，请先更新 Gloom。", "Fixture 需要 Gloom 9.9.9，请先更新 Gloom。"],
    [failure({ code: "remove-failed-after-removal", name: "Fixture" }, "Removal failed. Restart and try again.", "Could not remove Fixture. Removal failed. Restart and try again."),
      "移除失败，请重启后重试。", "无法移除 Fixture。移除失败，请重启后重试。"],
  ];
  for (const [entry, reason, text] of cases) {
    expect(displayPluginFailure(entry, "zh-CN")).toEqual({ reason, text });
    for (const language of OTHERS) expect(displayPluginFailure(entry, language)).toEqual({ reason: entry.reason, text: entry.text });
  }
});

test("statuses and footer keys change in Simplified Chinese alone", () => {
  const status = (text: string): MarketplaceStatus => ({ kind: "unsupported", text });
  expect(["needs 2.1", "errors (2)", "not on web", "on"].map((text) => displayPluginStatus(status(text), "zh-CN")))
    .toEqual(["需要 2.1", "错误（2）", "网页版不可用", "开启"]);
  // `[e]` before the whole word: the key is not its first letter.
  expect(pluginsHint("Disable", "disable", "zh-CN")).toBe(" 停用");
  for (const language of OTHERS) {
    expect(displayPluginStatus(status("needs 2.1"), language)).toBe("needs 2.1");
    expect(pluginsHint("Disable", "disable", language)).toBe("disable");
  }
});
