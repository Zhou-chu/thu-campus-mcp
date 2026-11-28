import type { BrowserContext, Browser } from "playwright-core";
export interface BrowserOptions {
  stateDir?: string;
  runtimeDir?: string;
  channel?: string;
  headless?: boolean;
  timeoutMs?: number;
  expectedAccountId?: string;
  expectedGeneration?: string;
  expectedVersion?: string | null;
  initialCookies?: any[];
  onSaved?: (state: any, result?: any) => Promise<void>;
  /** 统一身份认证凭据：只在内存里传给自动填表逻辑，不落盘、不写日志。 */
  account?: { username?: string; password?: string };
  signal?: AbortSignal;
}
export class BrowserError extends Error {
  code: string;
  constructor(code: string, message: string);
}
export const bundleRoot: string;
/**
 * 解析到 %SystemRoot% 下的固定可执行文件，不经过 PATH 查找。
 * 非 Windows、路径越界或文件不存在都会抛出 BrowserError。
 */
export function systemExecutable(
  relative: string,
  options?: { root?: string; platform?: string },
): Promise<string>;
export function authGuard(
  store: {
    generation(): Promise<string>;
    version(): Promise<string | undefined>;
  },
  expected?: { epoch?: string; version?: string | null },
): Promise<{ epoch: string; version: string | null }>;
export function browserConfig(options?: BrowserOptions): {
  stateDir: string;
  runtimeDir: string;
};
export function runtimeInfo(options?: BrowserOptions): Promise<any>;
export function installRuntime(options?: BrowserOptions): Promise<any>;
export function profileLease(options?: BrowserOptions): Promise<{
  config: ReturnType<typeof browserConfig>;
  release: () => Promise<void>;
}>;
export function readSnapshot(options?: BrowserOptions): Promise<any>;
export function saveSnapshot(
  options: BrowserOptions,
  state: any,
): Promise<void>;
export function openBrowser(options?: BrowserOptions): Promise<{
  context: BrowserContext;
  checkpoint: () => Promise<void>;
  close: () => Promise<void>;
  closed: Promise<void>;
  config: ReturnType<typeof browserConfig>;
}>;
export function withBrowser<T>(
  options: BrowserOptions,
  fn: (context: BrowserContext) => Promise<T>,
): Promise<T>;
export function browserStatus(options?: BrowserOptions): Promise<any>;
export function resetBrowser(options?: BrowserOptions): Promise<any>;
export function launchEphemeral(options?: BrowserOptions): Promise<Browser>;
