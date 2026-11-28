/**
 * 轻量 TTL 缓存：体育官网的目录接口很慢（实测 11.5 秒），同一份数据没必要每次都重新拉。
 *
 * - 命中且未过期直接返回；
 * - 过期后同一个 key 的并发请求共用一次上游调用（避免“连点三次就发三次”）；
 * - 失败不缓存，下一次仍会重试。
 */
export function createTtlCache({ ttlMs = 5 * 60_000, now = Date.now } = {}) {
  const items = new Map();
  const inflight = new Map();
  return {
    async get(key, load) {
      const hit = items.get(key);
      if (hit && now() - hit.at < ttlMs) return hit.value;
      if (inflight.has(key)) return inflight.get(key);
      const promise = Promise.resolve()
        .then(load)
        .then(value => {
          items.set(key, { value, at: now() });
          return value;
        })
        .finally(() => inflight.delete(key));
      inflight.set(key, promise);
      return promise;
    },
    clear() {
      items.clear();
    },
    get size() {
      return items.size;
    },
  };
}