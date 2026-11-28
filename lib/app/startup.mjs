/** 进程启动时的后台副作用：回收幽灵任务；非测试环境再预热体育目录（会访问校园站点）。 */
export function runStartupTasks({ warmSports = true } = {}) {
  const tasks = [import("../browser.mjs").then(module => module.reapInterruptedJobs())];
  if (warmSports) tasks.push(import("./sports.mjs").then(module => module.warmSportsMenu()));
  void Promise.all(tasks).catch(() => {});
}
