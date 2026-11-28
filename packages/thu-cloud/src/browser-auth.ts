import {
  withBrowser,
  authGuard,
  BrowserError,
  type BrowserOptions,
} from "@thu-campus/browser";
import type { Page } from "playwright-core";
import { digest } from "./storage.js";
import { AuthStore } from "./auth.js";
import { CLOUD, type Config } from "./config.js";
import { validateToken } from "./client.js";
import { CloudError } from "./types.js";
export function cookieToken(
  cookies: { name: string; value: string; domain: string }[],
): string | undefined {
  for (const c of cookies) {
    if (
      c.name !== "seahub_auth" ||
      c.domain.replace(/^\./, "") !== "cloud.tsinghua.edu.cn"
    )
      continue;
    try {
      let value = decodeURIComponent(c.value);
      if (value.startsWith('"') && value.endsWith('"'))
        value = value.slice(1, -1);
      const token = value.split("@").at(-1)!;
      if (/^[A-Za-z0-9._-]{20,512}$/.test(token) && token !== value)
        return token;
    } catch {
      /* invalid cookie */
    }
  }
}
/**
 * 统一身份认证页面的自动填表与提交。
 * 学校改版后“登录”可能不是 `<a onclick="doLogin()">`，所以按顺序试几个真正的提交方式，
 * 最后退回在密码框里按回车。只在本进程内存里使用账号密码，不写日志。
 */
export async function fillCasLogin(page: Page, account?: { username?: string; password?: string }): Promise<boolean> {
  const username = String(account?.username || "").trim();
  const password = typeof account?.password === "string" ? account.password : "";
  if (!username || !password) return false;
  let url: URL;
  try {
    url = new URL(page.url());
  } catch {
    return false;
  }
  if (url.origin !== "https://id.tsinghua.edu.cn" || !url.pathname.startsWith("/do/off/ui/auth/login/form/")) return false;
  const user = page.locator("#i_user");
  const pass = page.locator("#i_pass");
  try {
    if (!(await user.isVisible()) || !(await pass.isVisible())) return false;
    if (!(await user.inputValue())) await user.fill(username, { timeout: 5000 });
    if (!(await pass.inputValue())) await pass.fill(password, { timeout: 5000 });
  } catch {
    return false;
  }
  // 页面里的提交控件在不同版本下不一样：逐个尝试，最后用回车。
  for (const selector of ["#theform a[onclick*='doLogin']", "#theform button[type='submit']", "#theform .login-button", "#account-login", "#theform button"]) {
    try {
      const target = page.locator(selector).first();
      if ((await target.count()) === 0 || !(await target.isVisible())) continue;
      await target.click({ timeout: 5000 });
      return true;
    } catch {
      /* 换下一个选择器 */
    }
  }
  try {
    await pass.press("Enter", { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function browserLogin(
  config: Config,
  channel?: string,
  options: BrowserOptions = {},
) {
  const store = new AuthStore(config.stateDir);
  const { epoch: generation, version } = await authGuard(store, {
    epoch: options.expectedGeneration,
    version: options.expectedVersion,
  });
  try {
    return await withBrowser({ ...options, channel }, async (browser) => {
      const page = browser.pages()[0] || (await browser.newPage());
      await page.goto(CLOUD, { waitUntil: "domcontentloaded", timeout: 60000 });
      if (!options.headless)
        process.stderr.write("请在独立浏览器完成云盘登录；登录状态会保留。\n");
      const until =
        Date.now() + (options.timeoutMs ?? (options.headless ? 15000 : 600000));
      let autofillTried = false;
      while (Date.now() < until) {
        if (!autofillTried && options.account) {
          autofillTried = true;
          await fillCasLogin(page, options.account).catch(() => false);
        }
        if (!browser.pages().length)
          throw new CloudError("CANCELLED", "登录浏览器已关闭。");
        const token = cookieToken(await browser.cookies());
        if (token) {
          try {
            const data = await validateToken(token, config);
            if (
              options.expectedAccountId &&
              digest(data.account).slice(0, 16) !== options.expectedAccountId
            )
              throw new CloudError(
                "BROWSER_ACCOUNT_MISMATCH",
                "浏览器中的云盘账号与当前 MCP 账号不同，未替换认证。",
              );
            const authVersion = await store.saveIfCurrent(
              data,
              generation,
              version,
            );
            return {
              authVersion,
              accountId: digest(data.account).slice(0, 16),
              configured: true,
              mode: data.mode,
              protection: "Windows-DPAPI",
              message: "云盘令牌已在本机验证并加密保存。",
            };
          } catch (e) {
            if (
              !(e instanceof CloudError) ||
              !["AUTH_TOKEN", "AUTH_REQUIRED"].includes(e.code)
            )
              throw e;
          }
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      throw new CloudError(
        options.headless ? "BROWSER_LOGIN_REQUIRED" : "AUTH_TIMEOUT",
        "等待登录超时；也可用 auth login 在终端隐藏输入 Web API Token。",
      );
    });
  } catch (e) {
    if (e instanceof BrowserError) throw new CloudError(e.code, e.message);
    throw e;
  }
}
