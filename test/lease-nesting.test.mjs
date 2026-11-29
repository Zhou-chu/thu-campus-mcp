import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { acquireLease, readLease, withBrowserLease } from "../lib/browser-lease.mjs";
import { currentLeaseOwner, withLeaseOwner } from "../lib/lease-context.mjs";
import { openBrowserWithRetry } from "../lib/app/browser-open.mjs";

const temp = async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "lease-nest-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

test("已持租约时内层 withBrowserLease 不再抢租（MadModel 自死锁回归）", async t => {
  const dir = await temp(t);
  await withLeaseOwner("worker:job-1", async () => {
    assert.equal(currentLeaseOwner(), "worker:job-1");
    const value = await withBrowserLease(dir, { owner: "madmodel:123", label: "login:madmodel" }, async () => "ran");
    assert.equal(value, "ran", "内层应直接执行，而不是 BROWSER_BUSY");
  });
  assert.equal(await readLease(dir), null, "内层不应写盘");
});

test("已持租约时 openBrowserWithRetry 复用外层租约", async t => {
  const dir = await temp(t);
  await acquireLease(dir, { owner: "app:1", label: "体育场馆" });
  await withLeaseOwner("app:1", async () => {
    const browser = await openBrowserWithRetry({ stateDir: dir, open: async () => ({ close: async () => {} }), label: "sports:read" });
    assert.ok(browser);
  });
  const lease = await readLease(dir);
  assert.equal(lease?.owner, "app:1", "外层租约保持不变");
});

test("没有外层持租时仍然正常申请与释放", async t => {
  const dir = await temp(t);
  const browser = await openBrowserWithRetry({ stateDir: dir, open: async () => ({ close: async () => {} }), label: "seat:session" });
  assert.equal((await readLease(dir))?.owner?.startsWith("seat:session"), true);
  await browser.close();
  assert.equal(await readLease(dir), null);
});
