import {
  withBrowser,
  authGuard,
  BrowserError,
  type BrowserOptions,
} from "@thu-campus/browser";
import type { Page } from "playwright-core";
import { writeFile } from "node:fs/promises";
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

/** 把自动提交的结果记到状态目录，便于本地排查“为什么没点登录”（不含任何凭据）。 */
async function noteAutofill(config: Config, info: { url: string; submitted: boolean; reason: string; page?: string }) {
  try {
    const file = `${config.stateDir}/login-diagnostics.json`;
    await writeFile(
      file,
      JSON.stringify({ at: new Date().toISOString(), ...info }, null, 2) + "\n",
      "utf8",
    );
  } catch {
    /* 诊断写不进去不影响登录 */
  }
}

/** 云盘首页的“登录”入口：先点它才会跳到统一身份认证。 */
export async function clickCloudLoginEntry(page: Page): Promise<boolean> {
  try {
    const url = new URL(page.url());
    if (url.hostname !== "cloud.tsinghua.edu.cn") return false;
  } catch {
    return false;
  }
  for (const selector of ["a[href*='authlogin']", "a[href*='sso']", "a.login", ".login-btn", "a:text('登录')"]) {
    try {
      const target = page.locator(selector).first();
      if ((await target.count()) === 0 || !(await target.isVisible())) continue;
      await target.click({ timeout: 5000 });
      return true;
    } catch {
      /* 换下一个 */
    }
  }
  return false;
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
      let autofillDone = false;
      let autofillAttempts = 0;
      let lastAutofillAt = 0;
      while (Date.now() < until) {
        // 首页会先停在 cloud 域、随后才跳 CAS；因此要反复尝试，而不是只看第一眼。
        if (options.account && !autofillDone && Date.now() - lastAutofillAt > 2000 && autofillAttempts < 30) {
          lastAutofillAt = Date.now();
          autofillAttempts += 1;
          const before = page.url();
          const toCas = await clickCloudLoginEntry(page).catch(() => false);
          if (toCas) await new Promise((r) => setTimeout(r, 1500));
          const submitted = await fillCasLogin(page, options.account).catch(() => false);
          autofillDone = submitted;
          const pageHint = await page
            .evaluate(() => ({
              title: document.title,
              text: (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 120),
              forms: document.querySelectorAll("form").length,
              links: Array.from(document.querySelectorAll("a")).slice(0, 8).map((a) => (a.textContent || "").trim().slice(0, 20)),
            }))
            .catch(() => null);
          await noteAutofill(config, {
            url: page.url(),
            submitted,
            reason: submitted ? "submitted" : before.includes("id.tsinghua.edu.cn") ? "form-not-ready" : toCas ? "clicked-entry" : "not-on-cas",
            page: pageHint ? JSON.stringify(pageHint) : "",
          });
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
