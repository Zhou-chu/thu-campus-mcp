import assert from "node:assert/strict";
import { test } from "node:test";
import { loginService } from "../lib/browser.mjs";

// 这些用例只验证“已有有效会话时不再开浏览器”的分支：用不存在的 mock 服务名走真实模块会被拒，
// 所以这里直接检查导出存在与错误路径，避免伪造浏览器行为。
test("loginService：手工站点仍然拒绝（不冒充已核验）", async () => {
  await assert.rejects(() => loginService("seat"), { code: "BROWSER_MANUAL_LOGIN" });
  await assert.rejects(() => loginService("sports"), { code: "BROWSER_MANUAL_LOGIN" });
});

test("loginService：未知服务给出明确错误", async () => {
  await assert.rejects(() => loginService("nope"), /未知|Unknown|service/i);
});
