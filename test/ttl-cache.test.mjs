import assert from "node:assert/strict";
import { test } from "node:test";
import { createTtlCache } from "../lib/app/ttl-cache.mjs";

test("TTL 缓存：未过期直接命中，过期后重新加载", async () => {
  let clock = 1_000;
  let loads = 0;
  const cache = createTtlCache({ ttlMs: 100, now: () => clock });
  const load = async () => { loads += 1; return "value-" + loads; };
  assert.equal(await cache.get("k", load), "value-1");
  assert.equal(await cache.get("k", load), "value-1");
  assert.equal(loads, 1);
  clock += 150;
  assert.equal(await cache.get("k", load), "value-2");
  assert.equal(loads, 2);
});

test("TTL 缓存：并发同 key 只打一次上游，失败不缓存", async () => {
  let loads = 0;
  let fail = true;
  const cache = createTtlCache({ ttlMs: 60_000 });
  const load = async () => {
    loads += 1;
    await new Promise(resolve => setTimeout(resolve, 20));
    if (fail) throw new Error("upstream");
    return "ok";
  };
  await assert.rejects(() => Promise.all([cache.get("k", load), cache.get("k", load)]), /upstream/);
  assert.equal(loads, 1, "并发只应发起一次");
  fail = false;
  assert.equal(await cache.get("k", load), "ok");
  assert.equal(loads, 2, "失败不缓存，下一次重新加载");
});

test("TTL 缓存：clear 之后重新加载", async () => {
  let loads = 0;
  const cache = createTtlCache({ ttlMs: 60_000 });
  await cache.get("k", async () => { loads += 1; return 1; });
  cache.clear();
  await cache.get("k", async () => { loads += 1; return 2; });
  assert.equal(loads, 2);
  assert.equal(cache.size, 1);
});
