import { describe, expect, test } from "bun:test";
import { accountText } from "./display";

describe("account management display", () => {
  test("client metric labels translate only in zh-CN", () => {
    expect(accountText("Plan", "zh-CN")).toBe("方案");
    expect(accountText("Price", "zh-CN")).toBe("价格");
    expect(accountText("Trial", "zh-CN")).toBe("试用");
    expect(accountText("1Y", "zh-CN")).toBe("1 年");
    expect(accountText("1Y est.", "zh-CN")).toBe("1 年估算");
    expect(accountText("SPY Beta", "zh-CN")).toBe("SPY Beta");
    expect(accountText("Plan", "es")).toBe("Plan");
    expect(accountText("1Y", "zh-TW")).toBe("1Y");
  });
});
