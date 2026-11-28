import { describe, expect, it } from "vitest";
import { fillCasLogin } from "../src/browser-auth.js";

type Step = { selector: string; action: "click" | "enter" | "fill" };

/** 极简 Page 替身：只实现 fillCasLogin 用到的那几个方法。 */
function fakePage({ user = "", pass = "", visibleButtons = [] as string[], enterWorks = true } = {}) {
  const steps: Step[] = [];
  const locator = (selector: string) => ({
    first: () => locator(selector),
    count: async () => {
      if (selector === "#i_user" || selector === "#i_pass") return 1;
      return visibleButtons.includes(selector) ? 1 : 0;
    },
    isVisible: async () => selector === "#i_user" || selector === "#i_pass" || visibleButtons.includes(selector),
    inputValue: async () => (selector === "#i_user" ? user : pass),
    fill: async () => { steps.push({ selector, action: "fill" }); },
    click: async () => { steps.push({ selector, action: "click" }); },
    press: async () => {
      if (!enterWorks) throw new Error("enter failed");
      steps.push({ selector, action: "enter" });
    },
  });
  const page = {
    url: () => "https://id.tsinghua.edu.cn/do/off/ui/auth/login/form/abc/0",
    locator,
  };
  return { page, steps };
}

describe("统一身份认证自动提交", () => {
  it("优先点 <a onclick=doLogin>", async () => {
    const { page, steps } = fakePage({ visibleButtons: ["#theform a[onclick*='doLogin']", "#theform button"] });
    expect(await fillCasLogin(page as never, { username: "2024000000", password: "pw" })).toBe(true);
    expect(steps.filter(step => step.action === "click").map(step => step.selector)).toEqual(["#theform a[onclick*='doLogin']"]);
  });

  it("改版成普通按钮时点按钮，而不是什么都不做", async () => {
    const { page, steps } = fakePage({ visibleButtons: ["#theform button[type='submit']"] });
    expect(await fillCasLogin(page as never, { username: "2024000000", password: "pw" })).toBe(true);
    expect(steps.map(step => step.action)).toEqual(["fill", "fill", "click"]);
  });

  it("只有输入框时退回回车提交", async () => {
    const { page, steps } = fakePage({ visibleButtons: [] });
    expect(await fillCasLogin(page as never, { username: "2024000000", password: "pw" })).toBe(true);
    expect(steps.at(-1)).toEqual({ selector: "#i_pass", action: "enter" });
  });

  it("已填好密码就不再重复填写；缺账号或不在 CAS 页直接跳过", async () => {
    const filled = fakePage({ user: "2024000000", pass: "saved", visibleButtons: ["#theform button"] });
    expect(await fillCasLogin(filled.page as never, { username: "2024000000", password: "pw" })).toBe(true);
    expect(filled.steps.filter(step => step.action === "fill")).toHaveLength(0);

    const { page } = fakePage({ visibleButtons: ["#theform button"] });
    expect(await fillCasLogin(page as never, {})).toBe(false);
    const elsewhere = { url: () => "https://cloud.tsinghua.edu.cn/", locator: () => ({ first: () => ({ count: async () => 0 }) }) };
    expect(await fillCasLogin(elsewhere as never, { username: "u", password: "p" })).toBe(false);
  });
});
