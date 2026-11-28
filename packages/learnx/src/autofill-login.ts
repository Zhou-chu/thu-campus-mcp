import type { Page } from "playwright-core";

export type AutofillStep = "clicked" | "waiting" | "verification-required" | "none";

/**
 * 自动填充的默认限流参数。
 *
 * 原来直接写成参数默认值里的对象字面量：那个对象是跨调用共享的可变实例，
 * 任一次调用改了它就会影响后续调用（Sonar typescript:S7737）。
 * 这里提成冻结常量，默认行为不变。
 */
const defaultLimits: { maxSubmits: number; minGapMs: number } = Object.freeze({
  maxSubmits: 2,
  minGapMs: 2000,
});

/** Use only browser-saved credentials; return no password data to Node. */
export async function tryBrowserAutofillLogin(
  page: Page,
  state: { submits: number; lastClick: Map<string, number> },
  limits: { maxSubmits: number; minGapMs: number } = defaultLimits,
  expectedAccount = "",
): Promise<AutofillStep> {
  let url: URL;
  try { url = new URL(page.url()); } catch { return "none"; }
  const now = Date.now();
  const gated = (key: string) => now - (state.lastClick.get(key) ?? 0) < limits.minGapMs;
  const mark = (key: string) => state.lastClick.set(key, now);
  const visible = async (selector: string) => {
    try { const l = page.locator(selector).first(); return (await l.count()) > 0 && (await l.isVisible()); } catch { return false; }
  };
  try {
    if (url.origin === "https://learn.tsinghua.edu.cn") {
      if (await visible("a.chongxin")) {
        if (gated("chongxin")) return "waiting";
        mark("chongxin");
        await page.locator("a.chongxin").first().click({ timeout: 5000 });
        return "clicked";
      }
      if (url.pathname.startsWith("/f/login") && (await visible("#loginButtonId"))) {
        if (gated("loginButton")) return "waiting";
        mark("loginButton");
        await page.locator("#loginButtonId").click({ timeout: 5000 });
        return "clicked";
      }
      return "none";
    }
    if (url.origin === "https://id.tsinghua.edu.cn" && url.pathname.startsWith("/do/off/ui/auth/login/form/")) {
      if (await visible("#c_code")) return "verification-required";
      const action = await page.locator("#theform").getAttribute("action");
      if (!action || new URL(action, url).href !== "https://id.tsinghua.edu.cn/do/off/ui/auth/login/check") return "none";
      const user = page.locator("#i_user"), pass = page.locator("#i_pass");
      if (!(await user.isVisible()) || !(await pass.isVisible())) return "waiting";
      // Chromium restores the saved sign-in a moment after load; wait for it instead of submitting an empty form.
      const filled = (await user.evaluate(el => Boolean((el as HTMLInputElement).value))) && (await pass.evaluate(el => Boolean((el as HTMLInputElement).value)));
      if (!filled) return "waiting";
      if (!expectedAccount || (await user.inputValue()).trim() !== expectedAccount) return "none";
      if (state.submits >= limits.maxSubmits) return "waiting";
      if (gated("idSubmit")) return "waiting";
      mark("idSubmit");
      state.submits++;
      // 学校改版后登录按钮可能不再是 <a onclick="doLogin()">：按顺序试几种真正的提交方式，
      // 最后退回在密码框里按回车（表单的 onsubmit 会走同一套校验）。
      if (await clickFirst(page, ["#theform a[onclick*='doLogin']", "#theform button[type='submit']", "#theform .login-button", "#account-login", "#theform button"]))
        return "clicked";
      await pass.press("Enter", { timeout: 5000 }).catch(() => {});
      return "clicked";
    }
  } catch {
    return "waiting";
  }
  return "none";
}

/** 依次尝试多个选择器，点到第一个可见的就返回 true。 */
export async function clickFirst(page: Page, selectors: string[]): Promise<boolean> {
  for (const selector of selectors) {
    try {
      const target = page.locator(selector).first();
      if ((await target.count()) === 0) continue;
      if (!(await target.isVisible())) continue;
      await target.click({ timeout: 5000 });
      return true;
    } catch {
      /* 换下一个选择器 */
    }
  }
  return false;
}
