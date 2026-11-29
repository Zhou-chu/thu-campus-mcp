/**
 * 租约上下文：同一进程里「已经持有租约」时，内层不要再抢一次。
 *
 * 典型场景：worker 进程先以 `worker:<jobId>` 抢到租约，随后调用 MadModel 登录，
 * MadModel 又用 `madmodel:<pid>` 去抢——`acquireLease` 看到别人的 owner 就返回
 * BROWSER_BUSY，自己把自己锁死。app 侧的 `withBrowserLock` 嵌套
 * `openBrowserWithRetry` 是同一个问题。
 *
 * 规则：外层持租时把自己的 owner 写进本上下文，内层只读、不写盘；
 * 需要用环境变量传递是为了让 `node` 子进程（worker 里的按需 import）也能看到。
 */
const ENV_KEY = "THU_BROWSER_LEASE_OWNER";
let current = "";

export function currentLeaseOwner() {
  return current || process.env[ENV_KEY] || "";
}

/** 直接设置当前持有的 owner（用于 try/finally 场景）；传空字符串清除。 */
export function setLeaseOwner(owner) {
  current = owner || "";
  if (current) process.env[ENV_KEY] = current;
  else delete process.env[ENV_KEY];
}

/** 在已持有的租约下执行：期间内层申请一律复用，不重复写盘。 */
export async function withLeaseOwner(owner, fn) {
  const previous = current;
  const previousEnv = process.env[ENV_KEY];
  current = owner;
  process.env[ENV_KEY] = owner;
  try {
    return await fn();
  } finally {
    current = previous;
    if (previousEnv === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = previousEnv;
  }
}