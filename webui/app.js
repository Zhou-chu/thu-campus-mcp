import { readChatEvents } from "./chat-stream.js";
import { renderMarkdown, fetchArtifact, workspaceJob, createJobPoller, JOB_LABELS, authPresentation, storagePresentation, jobStoragePresentation } from "./workspace.js";

import { runAction } from "./ui-feedback.js";
import { recentSessions, sidebarStorageLabel } from "./sidebar.js";
import { HOME_ACTIONS, ADD_ACTIONS, ICON_PATHS, getHomeAction, homeIsEmpty } from "./chat-home.js";
import { busyWithTurn, createTurnQueue } from "./turn-queue.js";
import { createChatWidthUI } from "./chat-width-ui.js";
import { createRightSidebar } from "./right-sidebar.js";
import { createTimetableView } from "./timetable-view.js";
import { createSportsView } from "./sports-view.js";
import { createSeatView } from "./seat-view.js";
import { approvalPresentation, decideApproval } from "./approval.js";
import { buildApiUrl, sanitizeBaseUrl, sanitizePairCode, sanitizeToken, trimTrailingSlashes } from "./guards.js";
import { CONNECTION_KEY, LEGACY_BASE_KEY, LEGACY_TOKEN_KEY, resolveStartupConnection, writeConnection } from "./connection.js";

const state = {
  stats: new Map(),
  token: "",
  base: "",
  meta: null,
  view: "chat",
  messages: [],
  toolDetails: (() => { try { return localStorage.getItem("thu-campus.toolDetails") === "on"; } catch { return false; } })(),
  chatDraft: "",
  sessionId: null,
  busy: false,
  activeModel: "",
  stopping: false,
  stopRequested: false,
  controller: null,
  tools: [],
  sessions: [],
  schedules: [],
  providers: [],
  providersLoaded: false,
  providersActiveId: "",
  schedulesLoaded: false,
  schedulesError: "",
  schedulesRunner: null,
  sessionsError: "",
  settings: null,
  models: [],
  selectedModel: "",
  modelsLoading: false,
  modelSaving: false,
  effort: undefined,
  effortSaving: false,
  modelsError: "",
  authChecking: false,
  authError: "",
  authLoginBusy: "",
  authNotices: {},
  workspaceStorage: null,
  workspaceStorageLoading: false,
  workspaceStorageError: "",
  deeplinkCode: "",
  pairNotice: "",
};
const turnQueue = createTurnQueue({
  canRun: () => !state.busy && !state.stopping && !state.modelSaving && !state.modelsLoading && !!state.selectedModel,
  run: item => sendTurn(item.text),
  onChange: () => syncModelPickers(),
});
const el = (tag, props = {}, children = []) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key.startsWith("on") && typeof value === "function")
      node.addEventListener(key.slice(2), value);
    else if (key in node && key !== "list") node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children))
    if (child) node.append(child.nodeType ? child : document.createTextNode(String(child)));
  return node;
};
const clear = (node) => {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
};
const $ = (selector) => document.querySelector(selector);
const chatWidthUI = createChatWidthUI({ onError: toast });
const timetablePage = createTimetableView({ el, api });
const sportsPage = createSportsView({ el, api });
const seatPage = createSeatView({ el, api });
const rightSidebar = createRightSidebar({
  el, api, toast, renderRich, uploadFile,
  onResize: () => chatWidthUI.refresh(),
  canLoad: () => !!state.token || state.cookieAuth === true,
});
let toastTimer = 0;
function toast(message) {
  const node = $("#toast");
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 3200);
}
function renderRich(text) {
  return renderMarkdown(text, { origin: location.origin, onArtifact: downloadArtifact });
}
async function uploadFile(file) {
  const response = await fetch(endpoint("/api/sidebar/attachments?name=" + encodeURIComponent(file.name)), {
    method: "POST",
    headers: { authorization: "Bearer " + state.token, "content-type": "application/octet-stream" },
    body: file,
    credentials: "omit",
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) {
    const error = new Error(data?.error?.message || `附件上传失败（HTTP ${response.status}）`);
    error.code = data?.error?.code || `HTTP_${response.status}`;
    throw error;
  }
  return data.file;
}
async function downloadArtifact(link, anchor) {
  if (anchor.getAttribute("aria-busy") === "true") return;
  anchor.setAttribute("aria-busy", "true");
  anchor.parentNode?.querySelector(".download-error")?.remove();
  try {
    const { blob, filename } = await fetchArtifact(link.href, { origin: location.origin, base: state.base, token: state.token });
    const url = URL.createObjectURL(blob);
    const download = el("a", { href: url, download: filename, hidden: true });
    document.body.append(download);
    download.click();
    download.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    anchor.after(el("span", { class: "download-error error", role: "alert", text: "下载失败：" + error.message + " 点击链接重试。" }));
  } finally { anchor.removeAttribute("aria-busy"); }
}
/** 导出调试日志：必须带鉴权头取 Blob，原生 <a> 在令牌模式下必然 401。 */
async function downloadDebugLog(button) {
  if (button.getAttribute("aria-busy") === "true") return;
  button.setAttribute("aria-busy", "true");
  try {
    const response = await fetch(endpoint("/api/debug-log/download"), {
      headers: { authorization: "Bearer " + state.token },
      credentials: "omit",
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data?.error?.message || `导出失败（HTTP ${response.status}）`);
    }
    const url = URL.createObjectURL(await response.blob());
    const link = el("a", { href: url, download: "debug.jsonl", hidden: true });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    toast("导出日志失败：" + (error?.message || "请稍后重试。"));
  } finally { button.removeAttribute("aria-busy"); }
}
function endpoint(path) {
  // 只有校验通过的路径与服务器地址才会进入 fetch，避免把存储/查询串里的任意值拼成请求地址。
  return buildApiUrl(state.base, path);
}
async function api(path, { method = "GET", body, signal, headers: extra = {} } = {}) {
  const headers = { ...extra };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (state.token) headers.authorization = "Bearer " + state.token;
  // 没有设备令牌时走邮箱登录的 HttpOnly Cookie；写操作带防跨站标记。
  const viaCookie = !state.token;
  if (viaCookie && method !== "GET" && method !== "HEAD") headers["x-thu-csrf"] = "1";
  const response = await fetch(endpoint(path), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
    credentials: viaCookie ? "same-origin" : "omit",
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = { ok: false, error: { code: "BAD_RESPONSE", message: "服务返回了非 JSON 响应。" } };
  }
  if (!response.ok || data.ok === false) {
    const error = new Error(data?.error?.message || `请求失败（HTTP ${response.status}）`);
    error.code = data?.error?.code || `HTTP_${response.status}`;
    throw error;
  }
  return data;
}
function bootToken() {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
  const query = new URLSearchParams(location.search);
  const urlTokenRaw = hash.get("token") || query.get("token") || "";
  const urlBaseRaw = hash.get("base") || query.get("base") || "";
  const code = sanitizePairCode(hash.get("code") || query.get("code") || "");
  // 桌面启动器用一次性会话码代替令牌：码出现在 URL 里但没有长期价值。
  state.sessionCode = String(hash.get("session") || query.get("session") || "").slice(0, 120);
  let storedRaw = "", legacyTokenRaw = "", legacyBaseRaw = "";
  try {
    storedRaw = localStorage.getItem(CONNECTION_KEY) || "";
    legacyTokenRaw = localStorage.getItem(LEGACY_TOKEN_KEY) || "";
    legacyBaseRaw = localStorage.getItem(LEGACY_BASE_KEY) || "";
  } catch {}
  // 令牌与完整 base（含路径）绑定：链接换 base 但没有新令牌时必须重新配对。
  const connection = resolveStartupConnection({
    storedRaw, legacyTokenRaw, legacyBaseRaw, href: location.href, urlBaseRaw, urlTokenRaw,
  });
  state.base = connection.base;
  state.token = connection.token;
  writeConnection(localStorage, { base: connection.base, token: connection.token });
  if (connection.cleared) state.pairNotice = "服务器地址已更换，旧令牌不会沿用，请重新配对。";
  if (code) state.deeplinkCode = code;
  if (urlTokenRaw || code || state.sessionCode || urlBaseRaw || location.search || location.hash)
    history.replaceState(null, "", location.pathname);
}
function forgetToken() {
  state.token = "";
  writeConnection(localStorage, { base: state.base, token: "" });
}
async function redeemSessionCode() {
  if (!state.sessionCode) return false;
  const code = state.sessionCode;
  state.sessionCode = "";
  try {
    // 会话码由当前实例签发，兑换也必须回到当前源；不接受 ?base= 指向其它地址。
    const response = await fetch(location.origin + "/api/session/redeem", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "omit",
      body: JSON.stringify({ code }),
    });
    const data = await response.json().catch(() => ({}));
    const token = sanitizeToken(String(data?.token ?? ""));
    if (!response.ok || !data.ok || !token) throw new Error(data?.error?.message || "会话码无效或已过期。");
    state.token = token;
    writeConnection(localStorage, { base: state.base || location.origin, token });
    return true;
  } catch (e) {
    state.pairNotice = e.message || "会话码无效，请从电脑上重新打开。";
    return false;
  }
}
/* ---------------- 邮箱登录 ---------------- */
function showAuth(mode = "login") {
  state.authMode = mode === "register" ? "register" : "login";
  $("#app").hidden = true;
  $("#pair").hidden = true;
  $("#auth").hidden = false;
  const register = state.authMode === "register";
  $("#auth-title").textContent = register ? "创建账号" : "登录";
  $("#auth-submit").textContent = register ? "创建并登录" : "登录";
  $("#auth-switch").textContent = register ? "已有账号？登录" : "没有账号？创建账号";
  $("#auth-password").setAttribute("autocomplete", register ? "new-password" : "current-password");
  $("#auth-error").hidden = true;
  $("#auth-email").focus();
}
async function submitAuth(event) {
  event.preventDefault();
  const button = $("#auth-submit");
  const errorNode = $("#auth-error");
  const email = $("#auth-email").value.trim();
  const password = $("#auth-password").value;
  if (!email || !password) {
    errorNode.hidden = false;
    errorNode.textContent = "请填写邮箱与密码。";
    return;
  }
  button.disabled = true;
  errorNode.hidden = true;
  try {
    const response = await fetch(endpoint(state.authMode === "register" ? "/api/auth/register" : "/api/auth/login"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ email, password }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
      const map = {
        EMAIL_DOMAIN_NOT_ALLOWED: "只支持清华邮箱注册。",
        EMAIL_TAKEN: "该邮箱已注册，请直接登录。",
        INVALID_CREDENTIALS: "邮箱或密码不正确。",
        WEAK_PASSWORD: data?.error?.message || "密码至少 10 位。",
        RATE_LIMITED: "尝试过于频繁，请稍后再试。",
      };
      throw Object.assign(new Error(map[data?.error?.code] || data?.error?.message || "登录失败，请重试。"), { code: data?.error?.code });
    }
    state.token = "";
    state.cookieAuth = true;
    state.userEmail = data.user?.email || email;
    $("#auth").hidden = true;
    const ok = await refreshMeta();
    if (!ok) return;
    rightSidebar.init();
    $("#app").hidden = false;
    await loadSessions();
    render();
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
  } catch (e) {
    errorNode.hidden = false;
    errorNode.textContent = e.message || "登录失败，请检查网络。";
  } finally {
    button.disabled = false;
  }
}
async function readPublicConfig() {
  try {
    const response = await fetch(location.origin + "/api/auth/config", { credentials: "same-origin" });
    return await response.json().catch(() => ({}));
  } catch { return {}; }
}
/* ---------------- 配对 ---------------- */
function showPair(message) {
  $("#app").hidden = true;
  $("#auth").hidden = true;
  $("#pair").hidden = false;
  const fixedToken = state.pairingEnabled === false;
  $("#pair-guidance").hidden = !fixedToken;
  for (const node of document.querySelectorAll("#pair .field, #pair-submit, #pair .help-section")) node.hidden = fixedToken;
  if (fixedToken) {
    $("#pair-guidance").textContent = "这台电脑使用固定令牌，配对码不可用。请在电脑的仓库目录运行 node bin/thu-campus.mjs app link --url " + (state.base || location.origin) + "，用打印出的一次性链接打开（60 秒内有效）。";
  }
  const errorNode = $("#pair-error");
  errorNode.hidden = !message;
  errorNode.textContent = message || "";
  const baseInput = $("#pair-base");
  if (!baseInput.value) baseInput.value = state.base || location.origin;
  const codeInput = $("#pair-code");
  if (state.deeplinkCode && !codeInput.value) {
    codeInput.value = state.deeplinkCode;
    state.deeplinkCode = "";
  }
  if (state.token) {
    // 有令牌但被拒绝：清掉，回到配对
    forgetToken();
  }
}
const UNIFIED_ERRORS = {
  ACCOUNT_REQUIRED: "请填写学号、邮箱或用户名。",
  PASSWORD_REQUIRED: "请填写统一身份认证密码。",
  LEARNX_LOGIN_UNCONFIRMED: "学校统一认证没有通过：账号或密码不正确。",
  CAS_CAPTCHA_REQUIRED: "学校要求验证码或二次验证，请在运行实例的电脑上完成一次登录后再试。",
  LEARNX_LOGIN_TIMEOUT: "统一认证响应超时，请稍后重试。",
  UNIFIED_HTTPS_REQUIRED: "请用 HTTPS 打开这个地址后再登录。",
  UNIFIED_LOGIN_DISABLED: "这个实例使用固定令牌，请直接打开带令牌的链接。",
  UNIFIED_LOGIN_FAILED: "登录没有完成，请稍后重试。",
};
/** 清华账号直连登录：凭据交给运行实例去学校统一认证校验，成功后才拿到设备令牌。 */
async function submitUnified() {
  const button = $("#unified-submit");
  const errorNode = $("#unified-error");
  const base = sanitizeBaseUrl(location.origin);
  const account = $("#unified-account").value.trim();
  const password = $("#unified-password").value;
  const fail = message => { errorNode.hidden = false; errorNode.textContent = message; };
  errorNode.hidden = true;
  if (!base) return fail("请从运行实例的地址打开这个页面。");
  if (!account) return fail(UNIFIED_ERRORS.ACCOUNT_REQUIRED);
  if (!password) return fail(UNIFIED_ERRORS.PASSWORD_REQUIRED);
  button.disabled = true;
  button.textContent = "正在用学校统一认证校验…";
  try {
    const response = await fetch(base + "/api/auth/unified", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "omit",
      body: JSON.stringify({ account, password, deviceName: navigator.platform || "浏览器", platform: "webui", deviceKey: deviceKey() }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok)
      throw Object.assign(new Error(UNIFIED_ERRORS[data?.error?.code] || data?.error?.message || "登录失败"), { code: data?.error?.code });
    const issued = sanitizeToken(String(data.token ?? ""));
    if (!issued) throw new Error("服务器返回的设备令牌不合法，未保存。");
    state.token = issued;
    state.base = base;
    writeConnection(localStorage, { base, token: issued });
    $("#unified-password").value = "";
    $("#pair").hidden = true;
    $("#app").hidden = false;
    await refreshMeta();
    render();
  } catch (error) {
    fail(error.message || "登录失败，请稍后重试。");
  } finally {
    button.disabled = false;
    button.textContent = "登录";
  }
}
/** 设备标识与显示名解耦：同名同平台的两台机器不会互相顶掉会话。 */
function deviceKey() {
  const KEY = "campus-device-key";
  try {
    const existing = localStorage.getItem(KEY);
    if (existing && /^[A-Za-z0-9_-]{8,128}$/.test(existing)) return existing;
    const generated = (crypto.randomUUID?.() || String(Date.now()) + Math.random().toString(36).slice(2)).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
    localStorage.setItem(KEY, generated);
    return generated;
  } catch {
    return "";
  }
}
async function submitPair() {
  const button = $("#pair-submit");
  const errorNode = $("#pair-error");
  const base = sanitizeBaseUrl($("#pair-base").value) || sanitizeBaseUrl(location.origin);
  if (!base) {
    errorNode.hidden = false;
    errorNode.textContent = "服务器地址必须是 http(s) 地址。";
    return;
  }
  const code = sanitizePairCode($("#pair-code").value);
  if (!code) {
    errorNode.hidden = false;
    errorNode.textContent = "配对码是 6 位数字。";
    return;
  }
  button.disabled = true;
  errorNode.hidden = true;
  try {
    const response = await fetch(base + "/api/pair/redeem", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "omit",
      body: JSON.stringify({
        code,
        deviceName: navigator.platform || "浏览器",
        platform: "webui",
        deviceKey: deviceKey(),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
      const map = {
        PAIRING_EXPIRED: "配对码无效或已过期，请在电脑上重新生成。",
        PAIRING_LOCKED: "尝试过于频繁，请稍后再试。",
        PAIRING_INVALID: "配对码格式不对。",
        PAIRING_DISABLED: "这台电脑使用固定令牌，请直接打开带令牌的链接。",
      };
      throw Object.assign(new Error(map[data?.error?.code] || data?.error?.message || "配对失败"), {
        code: data?.error?.code,
      });
    }
    const issuedToken = sanitizeToken(String(data.token ?? ""));
    if (!issuedToken) throw new Error("服务器返回的设备令牌不合法，未保存。");
    state.token = issuedToken;
    state.base = base;
    // base 与新令牌一起写入同一条连接记录，避免两者不一致。
    writeConnection(localStorage, { base, token: issuedToken });
    $("#pair").hidden = true;
    $("#app").hidden = false;
    await refreshMeta();
    render();
  } catch (e) {
    errorNode.hidden = false;
    errorNode.textContent = e.message || "配对失败，请检查地址与网络。";
  } finally {
    button.disabled = false;
  }
}
/* ---------------- 元信息 ---------------- */
async function refreshMeta() {
  try {
    state.meta = await api("/api/meta");
    // 思考强度来自服务端持久化设置，首次加载时同步到本地状态。
    state.settings = { ...(state.settings || {}), modelName: state.meta.model?.name || "", reasoningEffort: state.meta.model?.reasoningEffort || "" };
    if (state.settings.compactTools === undefined) state.settings.compactTools = state.meta.model?.compactTools === true;
    // 只在首次加载采用服务端值；用户刚保存的值不被并发中的旧 meta 覆盖。
    if (state.effort === undefined) state.effort = state.meta.model?.reasoningEffort || "";
    acceptModels(state.meta.models, state.meta.model?.name);
    $("#health-dot").className = "dot ok";
    $("#account").textContent = "服务运行中";
    state.authError = "";
    await loadWorkspaceStorage();
    return true;
  } catch (e) {
    if (["AUTH_REQUIRED", "HTTP_401"].includes(e.code)) {
      showPair("令牌已失效，请重新配对。");
      return false;
    }
    $("#health-dot").className = "dot bad";
    $("#account").textContent = "服务连接失败";
    state.authError = "状态刷新失败：" + e.message;
    state.workspaceStorageError = "应用连接失败，无法核验云盘工作区。";
    updateStoragePanels();
    toast(e.message);
    return false;
  }
}
/* ---------------- 云盘默认工作区（只读查询；写入交给对话审批） ---------------- */
let storageController = null;
function updateStoragePanels() {
  for (const panel of document.querySelectorAll(".workspace-storage-view")) panel.draw();
}
async function loadWorkspaceStorage() {
  storageController?.abort();
  const current = new AbortController();
  storageController = current;
  state.workspaceStorageLoading = true;
  updateStoragePanels();
  try {
    const data = await api("/api/workspace/storage", { signal: current.signal });
    if (!data.storage || typeof data.storage !== "object") throw new Error("工作区状态响应无效，请重试查询。");
    if (current.signal.aborted) return;
    state.workspaceStorage = data.storage;
    state.workspaceStorageError = "";
  } catch (error) {
    if (!current.signal.aborted) state.workspaceStorageError = "工作区查询失败：" + error.message;
  } finally {
    if (storageController === current) {
      storageController = null;
      state.workspaceStorageLoading = false;
      updateStoragePanels();
    }
  }
}
function currentStoragePresentation() {
  return storagePresentation(state.workspaceStorage, { loading: state.workspaceStorageLoading, error: state.workspaceStorageError });
}
function workspaceStorageSummary() {
  const body = el("div", { class: "composer-popover-body cloud-status-panel" });
  const panel = el("details", { class: "workspace-storage-view workspace-storage-summary composer-popover cloud-picker" }, [
    el("summary", { "aria-label": "校园云盘" }, [homeIcon("cloud"), el("span", { text: "校园云盘" })]), body,
  ]);
  panel.draw = () => {
    const info = currentStoragePresentation();
    clear(body).append(el("span", { class: "state storage-status", dataset: { s: info.state }, text: info.label }));
    if (info.scope) body.append(el("span", { class: "small", text: info.scope.rootPath }));
    if (info.message) body.append(el("span", { class: info.state === "ready" ? "small muted" : "error", text: info.message }));
    body.append(el("button", { class: "ghost", type: "button", text: state.workspaceStorageLoading ? "查询中…" : "查询状态", disabled: state.workspaceStorageLoading, "aria-busy": String(state.workspaceStorageLoading), onclick: loadWorkspaceStorage }), el("button", {
      class: "ghost", type: "button", text: "设置工作区", onclick: () => { state.view = "settings"; render(); },
    }));
  };
  panel.draw();
  return panel;
}
function workspaceStorageCard() {
  const panel = el("section", { class: "settings-section workspace-storage-view workspace-storage-card" });
  panel.draw = () => {
    const expanded = !!panel.querySelector("details")?.open;
    const info = currentStoragePresentation();
    const body = el("div", { class: "settings-content" });
    const heading = el("div", { class: "workspace-heading" });
    if (info.scope) heading.append(el("span", { class: "storage-location", text: info.scope.rootPath }));
    heading.append(el("span", { class: "state storage-status", dataset: { s: info.state }, text: info.label }));
    body.append(heading);
    if (info.message) body.append(el("div", { class: info.state === "ready" ? "small" : "error", role: info.state === "ready" ? "status" : "alert", text: info.message }));
    const actions = el("div", { class: "settings-actions" }, [el("button", {
      class: "ghost", type: "button", text: state.workspaceStorageLoading ? "刷新中…" : "刷新工作区状态",
      "aria-label": "刷新工作区状态", "aria-busy": String(state.workspaceStorageLoading), disabled: state.workspaceStorageLoading, onclick: loadWorkspaceStorage,
    })]);
    if (info.canInitialize) actions.append(el("button", {
      class: "primary", type: "button", text: "在对话中初始化",
      onclick: () => useInChat(`请使用workspace_initialize（无需参数）初始化默认云盘工作区。只读预览范围：${pretty(info.scope)}。以服务端重新核验的精确范围为准，展示确认卡后等待我授权。`),
    }));
    if (info.state === "login-required") actions.append(el("button", { class: "ghost", type: "button", text: "前往登录", onclick: () => { state.view = "services"; render(); } }));
    body.append(actions);
    const record = el("details", { class: "auth-evidence storage-scope", open: expanded }, [el("summary", { text: "范围与核验" })]);
    if (info.scope) record.append(el("pre", { text: pretty(info.scope) }));
    if (info.checkedAt) record.append(el("div", { class: "small", text: "隐私核验：" + new Date(info.checkedAt).toLocaleString() }));
    if (info.code) record.append(el("div", { class: "small", text: "状态码：" + info.code }));
    if (!info.scope && !info.checkedAt && !info.code) record.append(el("div", { class: "small", text: "尚无可确认的云盘范围。" }));
    body.append(record);
    clear(panel).append(el("div", { class: "section-heading" }, [el("h3", { text: "默认工作区" })]), body);
  };
  panel.draw();
  return panel;
}

/* ---------------- 模型目录与选择 ---------------- */
const EFFORTS = [["", "默认"], ["low", "低"], ["medium", "中"], ["high", "高"]];
function effortPicker(id, compact = false) {
  const select = el("select", { id, "aria-label": "思考强度" });
  for (const [value, text] of EFFORTS) select.append(el("option", { value, text }));
  const field = el("label", { class: "model-field effort-field" + (compact ? " compact" : ""), htmlFor: id, title: "思考强度" }, [el("span", { text: compact ? "思考" : "思考强度" }), select]);
  const node = el("div", { class: "effort-picker" }, [field]);
  node.updateEffort = () => {
    select.value = state.effort ?? "";
    select.disabled = state.effortSaving;
    field.title = select.value ? "思考强度会随每次模型请求发送" : "默认：不发送思考强度参数";
  };
  select.addEventListener("change", async () => {
    const previous = state.effort ?? "";
    const chosen = select.value;
    state.effortSaving = true;
    node.updateEffort();
    try {
      const data = await api("/api/settings", { method: "PUT", body: { reasoningEffort: chosen } });
      state.settings = data.settings;
      state.effort = data.settings.reasoningEffort ?? "";
      toast(state.effort ? "思考强度已设为" + (EFFORTS.find(([value]) => value === state.effort)?.[1] || state.effort) : "已改回默认思考强度");
    } catch (e) {
      state.effort = previous;
      toast(e.message);
    } finally {
      state.effortSaving = false;
      node.updateEffort();
    }
  });
  node.updateEffort();
  return node;
}
function acceptModels(models, current) {
  state.models = Array.isArray(models) ? models.filter((model) => model?.id) : [];
  state.selectedModel = current || state.selectedModel || state.models[0]?.id || "";
  state.modelsError = state.models.length ? "" : "未获取到可用模型，请刷新模型列表。";
}
function syncModelPickers() {
  refreshSidebar();
  syncChatLayout();
  const send = $("#chat-send");
  if (send) {
    send.disabled = !state.selectedModel;
    const label = hasQueuedWork() ? "加入队列" : "发送";
    send.setAttribute("aria-label", label);
    send.title = label;
  }
  const stop = $("#chat-stop");
  if (stop) { stop.hidden = !state.busy; stop.disabled = state.stopping; }
  for (const panel of document.querySelectorAll(".turn-queue")) panel.draw();
  for (const picker of document.querySelectorAll(".model-picker")) picker.updateModels();
  for (const picker of document.querySelectorAll(".effort-picker")) picker.updateEffort();
}
async function refreshModels() {
  if (state.modelsLoading || state.modelSaving) return;
  state.modelsLoading = true;
  state.modelsError = "";
  syncModelPickers();
  try {
    const data = await api("/api/models?refresh=1");
    acceptModels(data.models, data.current);
  } catch (e) {
    state.modelsError = e.message + (state.models.length ? "（仍显示上次成功获取的列表）" : "");
  } finally {
    state.modelsLoading = false;
    syncModelPickers();
    void turnQueue.drain();
  }
}
function modelPicker(id, compact = false) {
  const select = el("select", { id, "aria-label": "对话模型" });
  const refresh = el("button", { class: compact ? "icon-btn model-refresh" : "ghost", type: "button", "aria-label": "刷新模型", title: "刷新模型", onclick: refreshModels });
  const status = el("span", { class: "small muted model-status", role: "status", "aria-live": "polite" });
  const label = el("label", { class: "model-field", htmlFor: id }, [el("span", { text: "对话模型" }), select]);
  const picker = el("div", { class: "model-picker" }, [label, refresh, status]);
  picker.updateModels = () => {
    clear(select);
    const textOf = model => (compact ? model.label || model.id : model.label === model.id ? model.id : `${model.label} · ${model.id}`);
    for (const model of state.models) select.append(el("option", { value: model.id, text: textOf(model) }));
    if (!state.models.some((model) => model.id === state.selectedModel)) {
      select.prepend(el("option", {
        value: state.selectedModel,
        text: state.selectedModel ? `${state.selectedModel}（当前目录中不可用）` : "暂无可用模型",
        disabled: true,
      }));
    }
    select.value = state.selectedModel;
    select.disabled = state.modelSaving || state.modelsLoading || !state.models.length;
    // 输入区空间有限：完整模型名放进 title，避免只剩一个被裁掉的字。
    const current = state.models.find(model => model.id === state.selectedModel);
    select.title = current ? textOf(current) : (state.selectedModel ? `${state.selectedModel}（当前目录中不可用）` : "暂无可用模型");
    select.setAttribute("aria-label", state.busy ? "下一轮模型" : "对话模型");
    refresh.disabled = state.modelSaving || state.modelsLoading;
    refresh.setAttribute("aria-busy", String(state.modelsLoading));
    if (compact) refresh.replaceChildren(homeIcon("refresh"));
    else refresh.textContent = state.modelsLoading ? "刷新中…" : "刷新模型";
    status.className = "small model-status " + (state.modelsError ? "error" : "muted");
    status.textContent = state.modelsLoading ? "正在刷新…" : state.modelSaving ? "正在保存…" : state.modelsError || (state.busy && state.selectedModel !== state.activeModel ? "下一轮生效" : "");
    status.hidden = !status.textContent;
  };
  select.addEventListener("change", async () => {
    const previous = state.selectedModel;
    const chosen = select.value;
    state.modelSaving = true;
    state.modelsError = "";
    syncModelPickers();
    try {
      const data = await api("/api/settings", { method: "PUT", body: { modelName: chosen } });
      state.settings = data.settings;
      state.selectedModel = data.settings.modelName;
      if (state.meta?.model) state.meta.model.name = state.selectedModel;
      toast((state.busy ? "下一轮将使用" : "模型已切换为") + state.selectedModel);
    } catch (e) {
      state.selectedModel = previous;
      state.modelsError = "模型未切换：" + e.message;
      turnQueue.pause("模型保存失败，请重试或确认后继续。");
      toast(state.modelsError);
    } finally {
      state.modelSaving = false;
      syncModelPickers();
      void turnQueue.drain();
    }
  });
  picker.updateModels();
  return picker;
}
/* ---------------- 对话 ---------------- */
function blocksFromSession(session) {
  const blocks = [];
  for (const message of session.messages || []) {
    if (message.role === "user") blocks.push({ kind: "user", text: message.content || "" });
    else if (message.role === "assistant") {
      if (typeof message.reasoning === "string" && message.reasoning)
        blocks.push({ kind: "reasoning", text: message.reasoning, status: message.aborted ? "stopped" : message.interrupted ? "error" : "done" });
      if (message.content) blocks.push({ kind: "assistant", text: message.content, done: true });
      for (const call of message.toolCalls || [])
        blocks.push({ kind: "tool", name: call.name, args: call.arguments, state: "done" });
    } else if (message.role === "tool") {
      const last = [...blocks].reverse().find((b) => b.kind === "tool" && b.state === "done" && b.result === undefined);
      let parsed;
      try {
        parsed = JSON.parse(message.content || "{}");
      } catch {
        parsed = { raw: message.content };
      }
      if (last) {
        last.result = parsed;
        // 历史里的失败调用要如实显示，不能一律标成「完成」。
        if (parsed?.ok === false) last.state = "failed";
      }
    }
  }
  return blocks;
}
function bubbleFor(block) {
  const node = el("div", { class: "bubble " + (block.kind === "user" ? "user" : block.kind === "notice" ? "notice" : "assistant") });
  const rich = el("div", { class: "rich" });
  node.append(rich);
  block.node = node;
  block.rich = rich;
  setBubbleText(block, block.text || "");
  return node;
}
function setBubbleText(block, text) {
  if (!block.rich) return;
  clear(block.rich).append(renderRich(text));
}
function reasoningFor(block) {
  const details = el("details", { class: "reasoning-block", open: !!block.open });
  const summary = el("summary", { "aria-live": "polite" });
  const content = el("div", { class: "reasoning-content", "aria-live": "off" });
  details.append(summary, content);
  details.addEventListener("toggle", () => { block.open = details.open; });
  content.dataset.followTail = "true";
  content.addEventListener("scroll", () => trackTail(content));
  block.node = details;
  block.summary = summary;
  block.contentNode = content;
  updateReasoning(block);
  return details;
}
function updateReasoning(block) {
  if (!block.node) return;
  const labels = { streaming: "思考中…", done: "思考过程", stopped: "思考已停止", error: "思考已中断" };
  block.summary.textContent = labels[block.status] || labels.done;
  block.node.dataset.state = block.status || "done";
  block.contentNode.textContent = block.text || "";
  scrollIfNearBottom(block.contentNode);
}
const workspaceJobs = new Map();
const jobPoller = createJobPoller({
  isActive: () => state.view === "chat" && !document.hidden && (!!state.token || state.cookieAuth === true) && !$("#app").hidden,
  getJobs: () => [...workspaceJobs.values()].filter(job => job.sessionId === state.sessionId),
  readJob: (job, signal) => api(job.statusUrl, { signal }),
  onUpdate: job => rememberJob(job),
  onError: (job, error) => rememberJob({ ...job, requestError: "查询失败：" + error.message }),
});
function rememberJob(job) {
  workspaceJobs.set(job.statusUrl, job);
  for (const block of state.messages) {
    if (block.job?.statusUrl === job.statusUrl) { block.job = job; applyToolState(block); }
  }
}
function attachJob(block, fresh = false) {
  const parsed = workspaceJob(block.result);
  if (parsed) {
    block.job = fresh ? parsed : workspaceJobs.get(parsed.statusUrl) || parsed;
    workspaceJobs.set(parsed.statusUrl, block.job);
  }
}
function useInChat(text) {
  state.chatDraft = text;
  state.view = "chat";
  render();
  const input = $("#composer");
  input.value = text;
  autoGrow(input);
  input.focus();
}
function storageForBlock(block) {
  const result = block.result?.ok === true ? block.result.data : block.result;
  return jobStoragePresentation(block.job || result);
}
function syncRecoveryButton(subject) {
  return el("button", {
    class: "ghost", type: "button", text: "在对话中恢复同步",
    onclick: () => useInChat(`请使用workspace_sync（无需参数）检查${subject}的云盘同步并恢复。保留已有本地结果，不要重新运行计算；任何云盘写入前先展示目标范围并等待确认。`),
  });
}
function drawWorkspaceJob(block) {
  const job = block.job;
  const panel = clear(block.jobNode);
  const sync = storageForBlock(block);
  panel.hidden = !job && !sync.visible;
  if (!job) {
    if (sync.visible) {
      if (sync.message || sync.code) panel.append(el("div", { class: "error job-sync-message", role: "alert", text: sync.message || sync.code }));
      if (["failed", "unconfirmed"].includes(sync.state)) panel.append(syncRecoveryButton(block.name || "当前工作区"));
    }
    return;
  }
  const info = [job.runtime, job.scriptPath].filter(Boolean).join(" · ");
  if (info) panel.append(el("div", { class: "job-meta", text: info }));
  if (!sync.visible) panel.append(el("div", { class: "small muted", text: sync.label }));
  if (sync.message) panel.append(el("div", { class: sync.state === "failed" ? "error job-sync-message" : "small job-sync-message", role: sync.state === "failed" ? "alert" : "status", text: sync.message }));
  const actions = el("div", { class: "job-actions" });
  if (job.state === "running" || job.cleanupPending === true) actions.append(el("button", {
    class: "ghost danger", type: "button", text: job.stopping ? "正在停止…" : job.cleanupPending ? "重试停止" : "停止作业", disabled: job.stopping,
    onclick: async () => {
      rememberJob({ ...job, stopping: true });
      jobPoller.sync();
      try {
        const data = await api(job.statusUrl + "/stop", { method: "POST" });
        const next = data?.ok === true ? workspaceJob(data.job) : null;
        if (!next || next.statusUrl !== job.statusUrl) throw new Error("停止响应无效，请查询实际状态。");
        rememberJob(next);
      } catch (error) {
        const latest = workspaceJobs.get(job.statusUrl) || job;
        rememberJob({ ...latest, stopping: false, requestError: "停止失败：" + error.message });
      } finally { jobPoller.sync(); }
    },
  }));
  if (job.requestError) {
    panel.append(el("div", { class: "error", role: "alert", text: job.requestError }));
    actions.append(el("button", {
      class: "ghost", type: "button", text: "重试查询",
      onclick: async () => {
        const latest = workspaceJobs.get(job.statusUrl) || job;
        rememberJob({ ...latest, requestError: "" });
        jobPoller.sync();
      },
    }));
  }
  if (["failed", "timed_out", "interrupted"].includes(job.state)) actions.append(el("button", {
    class: "ghost", type: "button", text: "在对话中处理",
    onclick: () => useInChat(`请检查作业${job.jobId}的状态与日志，说明失败原因并给出恢复方案；再次执行前先确认。`),
  }));
  if (["failed", "unconfirmed"].includes(sync.state)) actions.append(syncRecoveryButton(`作业${job.jobId}`));
  if (actions.childNodes.length) panel.append(actions);
  const logs = el("details", { class: "job-logs", open: !!block.logsOpen });
  logs.addEventListener("toggle", () => { block.logsOpen = logs.open; });
  logs.append(el("summary", { text: "作业日志" }));
  for (const key of ["stdout", "stderr"]) logs.append(el("div", { class: "small muted", text: key }), el("pre", { text: job[key] || "（暂无输出）" }));
  if (job.error) logs.append(el("pre", { text: pretty(job.error) }));
  panel.append(logs);
}
function toolCardFor(block) {
  const details = el("details", { class: "tool-card", dataset: { state: block.state || "done" } });
  const summary = el("summary", {});
  const name = el("span", { class: "tool-name", text: block.name || "工具" });
  const stateText = el("span", { class: "tool-state" });
  const syncText = el("span", { class: "job-storage-state", hidden: true });
  summary.append(name, el("span", { class: "job-summary-states" }, [stateText, syncText]));
  const body = el("div", { class: "stack" });
  const args = el("pre", { text: pretty(block.args) });
  const result = el("pre", {});
  const resultLabel = el("div", { class: "small muted", text: "结果" });
  const jobNode = el("div", { class: "workspace-job stack", hidden: true });
  details.open = !!block.open;
  details.addEventListener("toggle", () => { block.open = details.open; });
  body.append(jobNode, el("div", { class: "small muted", text: "参数" }), args, resultLabel, result);
  details.append(summary, body);
  block.node = details;
  block.summary = summary;
  block.stateText = stateText;
  block.syncText = syncText;
  block.resultNode = result;
  block.resultLabel = resultLabel;
  block.jobNode = jobNode;
  attachJob(block);
  applyToolState(block);
  return details;
}
function applyToolState(block) {
  if (!block.node) return;
  const job = block.job;
  block.node.dataset.state = job ? job.state === "running" ? "running" : job.state === "succeeded" ? "done" : "failed" : block.state || "done";
  clear(block.stateText);
  const sync = storageForBlock(block);
  block.syncText.hidden = !sync.visible;
  block.syncText.textContent = sync.label;
  block.syncText.dataset.s = sync.state;
  if (job) block.stateText.textContent = job.state === "succeeded" && sync.visible ? "计算完成" : JOB_LABELS[job.state];
  else if (block.state === "running") {
    block.stateText.append(el("span", { class: "spinner" }), document.createTextNode("执行中"));
  } else if (block.state === "failed") block.stateText.textContent = "失败";
  else block.stateText.textContent = sync.state === "unconfirmed" ? "本地操作完成" : "完成";
  block.resultNode.hidden = block.resultLabel.hidden = !!job;
  drawWorkspaceJob(block);
  if (block.result !== undefined && block.resultNode)
    block.resultNode.textContent = pretty(block.result);
  else if (block.error && block.resultNode) block.resultNode.textContent = JSON.stringify(block.error, null, 2);
}
/** 风险默认可见；冻结参数按需展开，处理后收起并保留本页记录。 */
function confirmCardFor(block) {
  const node = el("details", { class: "confirm-card" });
  const status = el("span", { class: "confirm-state", "aria-live": "polite" });
  const summary = el("summary", {}, [status, el("span", { class: "tool-name", text: block.name || "工具" })]);
  const body = el("div", { class: "confirm-body" });
  const payload = el("details", { class: "confirm-details" });
  payload.append(el("summary", { text: "查看参数与冻结脚本" }), el("pre", { class: "confirm-payload", text: pretty(block.args) }));
  payload.addEventListener("toggle", () => { block.payloadOpen = payload.open; });
  node.addEventListener("toggle", () => { block.expanded = node.open; });
  const errorNode = el("div", { class: "error", role: "alert", hidden: true });
  const actions = el("div", { class: "confirm-actions" });
  const allowBtn = el("button", { class: "primary", type: "button", text: "允许执行" });
  const denyBtn = el("button", { class: "ghost danger", type: "button", text: "拒绝" });
  const sessionId = state.sessionId;
  const refresh = (restoreFocus = false) => {
    const focused = actions.contains(document.activeElement) || (restoreFocus && document.activeElement === document.body);
    const view = approvalPresentation(block);
    node.dataset.state = view.state;
    node.setAttribute("aria-busy", String(view.busy));
    status.textContent = view.label;
    node.open = view.open;
    payload.open = !!block.payloadOpen;
    allowBtn.disabled = denyBtn.disabled = view.busy || view.decided;
    actions.hidden = view.decided;
    errorNode.hidden = !view.error;
    errorNode.textContent = view.error;
    if (focused && view.decided && node.isConnected) summary.focus({ preventScroll: true });
  };
  const decide = async (allow) => {
    const restoreFocus = actions.contains(document.activeElement);
    const pending = decideApproval(block, allow, () => api(`/api/chat/${sessionId}/confirm`, {
      method: "POST", body: { callId: block.callId, allow },
    }));
    block.refreshConfirm();
    await pending;
    block.refreshConfirm(restoreFocus);
  };
  allowBtn.addEventListener("click", () => decide(true));
  denyBtn.addEventListener("click", () => decide(false));
  actions.append(allowBtn, denyBtn);
  body.append(el("p", { class: "confirm-risk", text: typeof block.risk === "string" && block.risk.trim() ? block.risk : "此操作会改动校园数据。" }), payload, errorNode, actions);
  node.append(summary, body);
  block.node = node;
  block.refreshConfirm = refresh;
  refresh();
  return node;
}
function pretty(value) {
  if (typeof value === "string") {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return String(value);
  }
}
function homeIcon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("home-icon");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", ICON_PATHS[name] || ICON_PATHS.plus);
  svg.append(path);
  return svg;
}
function syncChatLayout() {
  const chat = document.querySelector(".chat");
  if (!chat) return;
  const empty = String(homeIsEmpty(state.messages, hasQueuedWork()));
  if (chat.dataset.empty === empty) return;
  chat.dataset.empty = empty;
  const input = $("#composer");
  if (input) autoGrow(input);
}
function activateHomeAction(id, input) {
  const action = getHomeAction(id);
  if (!action) return;
  for (const popover of document.querySelectorAll(".composer-popover[open]")) popover.open = false;
  if (action.view) { state.view = action.view; render(); return; }
  const draft = input.value.trim();
  input.value = draft ? draft + "\n\n" + action.prompt : action.prompt;
  state.chatDraft = input.value;
  autoGrow(input);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}
function composerAddMenu(input) {
  const menu = el("div", { class: "composer-popover-body add-actions" });
  for (const action of ADD_ACTIONS) menu.append(el("button", {
    type: "button", class: "add-action", onclick: () => activateHomeAction(action.id, input),
  }, [homeIcon(action.icon), el("span", { text: action.label })]));
  return el("details", { class: "composer-popover add-menu" }, [
    el("summary", { "aria-label": "添加内容", title: "添加内容" }, [homeIcon("plus")]), menu,
  ]);
}
function hasQueuedWork() {
  const queue = turnQueue.snapshot();
  // 只有“正在跑”才禁用入口；暂停后留下的 pending 不能把“新对话”锁死。
  return busyWithTurn({ busy: state.busy, stopping: state.stopping, running: queue.running });
}
/** 离开当前会话前处理待发队列：明确告知会清空几条，确认后才丢。 */
function leaveCurrentConversation() {
  const pending = pendingQueueLength();
  if (!pending) return true;
  if (!confirm(`队列里还有 ${pending} 条未发送的消息，离开会清空。继续？`)) return false;
  turnQueue.clear();
  return true;
}
function submitDraft(textarea) {
  const text = textarea.value.trim();
  if (!text || !state.selectedModel) return;
  const queue = turnQueue.snapshot();
  if (!hasQueuedWork() && queue.paused) turnQueue.resume();
  if (!turnQueue.enqueue(text)) return;
  textarea.value = "";
  state.chatDraft = "";
  autoGrow(textarea);
  void turnQueue.drain();
}
function takeBackQueued(id) {
  const item = turnQueue.remove(id);
  if (!item) return;
  const input = $("#composer");
  const draft = input?.value || state.chatDraft;
  state.chatDraft = draft ? draft + "\n\n" + item.text : item.text;
  if (input) { input.value = state.chatDraft; autoGrow(input); input.focus(); }
}
function queuePanel() {
  const panel = el("div", { class: "turn-queue", hidden: true });
  panel.draw = () => {
    const queue = turnQueue.snapshot();
    const expanded = !!panel.querySelector("details")?.open;
    panel.hidden = queue.pending.length === 0;
    clear(panel);
    if (panel.hidden) return;
    const details = el("details", { class: "queue-details", open: expanded }, [
      el("summary", {}, [el("span", { class: "queue-state", role: "status", text: "待发" + queue.pending.length + "条" + (queue.paused ? " · 已暂停" : "") })]),
    ]);
    if (queue.paused) details.append(el("p", { class: "queue-reason", text: queue.paused }));
    const list = el("ol", { class: "queue-list" });
    for (const item of queue.pending) list.append(el("li", { class: "queue-row", dataset: { queueId: item.id } }, [
      el("span", { class: "queue-text", text: item.text }),
      el("button", { class: "ghost", type: "button", text: "取回", "aria-label": "取回待发消息", onclick: () => takeBackQueued(item.id) }),
    ]));
    details.append(list);
    const actions = el("div", { class: "queue-actions" });
    if (queue.paused) actions.append(el("button", { class: "ghost", type: "button", text: "继续队列", disabled: state.busy || state.stopping || queue.running, onclick: () => { turnQueue.resume(); void turnQueue.drain(); } }));
    actions.append(el("button", { class: "ghost", type: "button", text: "清空", "aria-label": "清空待发消息", onclick: () => { if (confirm("清空这" + queue.pending.length + "条未发送消息？")) turnQueue.clear(); } }));
    panel.append(details, actions);
  };
  panel.draw();
  return panel;
}
async function stopCurrentTurn() {
  if (!state.busy || state.stopping) return;
  state.stopRequested = true;
  state.stopping = true;
  turnQueue.pause("当前轮已请求停止，待发消息已暂停。");
  syncModelPickers();
  try {
    if (state.sessionId) await api("/api/chat/" + state.sessionId + "/abort", { method: "POST" });
    else state.controller?.abort();
  } catch (e) {
    turnQueue.pause("停止请求失败，请重试停止；待发消息保持暂停。");
    toast(e.message);
  } finally { state.stopping = false; syncModelPickers(); }
}
function formatTokens(value) {
  if (!Number.isFinite(value) || value <= 0) return "";
  if (value >= 1e8) return (value / 1e8).toFixed(2) + "亿";
  if (value >= 1e4) return (value / 1e4).toFixed(1) + "万";
  return String(Math.round(value));
}

function sessionStats(key) {
  const id = key || "draft";
  if (!state.stats.has(id)) {
    const draft = state.stats.get("draft");
    state.stats.set(id, draft || { turns: 0 });
    if (draft && id !== "draft") state.stats.delete("draft");
  }
  return state.stats.get(id);
}

function statsText() {
  const stats = sessionStats(state.sessionId);
  if (!stats.turns) return "";
  const parts = ["第 " + stats.turns + " 轮"];
  if (stats.steps) parts.push(stats.steps + " 步");
  if (stats.rate) parts.push(stats.rate.toFixed(0) + " tok/s");
  const total = formatTokens(stats.totalTokens);
  if (total) parts.push(total + " tok");
  if (Number.isFinite(stats.cachePct)) parts.push("缓存 " + stats.cachePct.toFixed(0) + "%");
  return parts.join(" · ");
}

function statsNode() {
  const text = statsText();
  return el("div", { class: "chat-stats", id: "chat-stats", role: "status", hidden: !text, text });
}

function refreshStats() {
  const node = $("#chat-stats");
  if (!node) return;
  node.textContent = statsText();
  node.hidden = !node.textContent;
}

function chatView() {
  const wrap = el("div", { class: "stack chat", dataset: { empty: String(homeIsEmpty(state.messages, hasQueuedWork())) } });
  const hero = el("div", { class: "chat-home" }, [
    el("div", { class: "home-eyebrow", text: "校园工作台" }),
    el("h2", { class: "home-title" }, [el("span", { text: "今天，" }), el("span", { text: "想完成什么？" })]),
  ]);
  const messages = el("div", { class: "messages", id: "messages", role: "log", "aria-live": "polite", "aria-relevant": "additions text", "aria-label": "对话内容" });
  messages.dataset.followTail = "true";
  messages.addEventListener("scroll", () => trackTail(messages));
  const textarea = el("textarea", { id: "composer", rows: 1, value: state.chatDraft, placeholder: "向校园助手提问…", "aria-label": "消息", "aria-keyshortcuts": "Enter Shift+Enter" });
  const sendButton = el("button", { id: "chat-send", class: "primary composer-send", type: "button", "aria-label": "发送", title: "发送" }, [homeIcon("send")]);
  const stopButton = el("button", { id: "chat-stop", class: "ghost danger composer-stop", type: "button", "aria-label": "停止", title: "停止", hidden: true }, [homeIcon("stop")]);
  const actions = el("div", { class: "composer-actions" }, [composerAddMenu(textarea), workspaceStorageSummary()]);
  const submit = el("div", { class: "composer-submit" }, [sendButton, stopButton]);
  const footer = el("div", { class: "composer-footer" }, [actions, modelPicker("chat-model", true), effortPicker("chat-effort", true), submit]);
  const composer = el("div", { class: "composer" }, [textarea, footer]);
  const quick = el("div", { class: "home-shortcuts", role: "group", "aria-label": "常用指令" });
  for (const action of HOME_ACTIONS) quick.append(el("button", {
    class: "home-shortcut", type: "button", dataset: { action: action.id }, onclick: () => activateHomeAction(action.id, textarea),
  }, [homeIcon(action.icon), el("span", { text: action.label })]));
  const dock = el("div", { class: "chat-dock" }, [queuePanel(), statsNode(), composer]);
  wrap.append(...chatWidthUI.handles(), hero, messages, dock, quick);
  for (const block of state.messages) messages.append(blockNode(block));
  const send = () => submitDraft(textarea);
  sendButton.addEventListener("click", send);
  textarea.addEventListener("input", () => { state.chatDraft = textarea.value; autoGrow(textarea); });
  textarea.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(); }
  });
  stopButton.addEventListener("click", stopCurrentTurn);
  if (state.busy) stopButton.hidden = false;
  return wrap;
}
function autoGrow(textarea) {
  textarea.style.height = "auto";
  textarea.style.height = Math.min(textarea.scrollHeight, 160) + "px";
}
/** 只负责把一个块变成节点；不碰文档，历史消息渲染时容器可能还没挂到页面。 */
function blockNode(block) {
  if (block.kind === "reasoning") return reasoningFor(block);
  if (block.kind === "tool") {
    const node = toolCardFor(block);
    // 工具调用流程默认不占用对话主界面，统一放到「设置 → 工具调用记录」查看。
    node.hidden = !state.toolDetails;
    return node;
  }
  if (block.kind === "confirm") return confirmCardFor(block);
  if (block.kind === "error")
    return el("div", { class: "bubble err", text: (block.code ? `[${block.code}] ` : "") + block.message });
  if (block.kind === "notice") {
    const node = el("div", { class: "bubble notice", text: block.message });
    block.node = node;
    return node;
  }
  return bubbleFor(block);
}
function appendBlock(block) {
  const container = $("#messages");
  if (!container) return null;
  const node = blockNode(block);
  container.append(node);
  scrollIfNearBottom(container);
  return node;
}
function trackTail(container) {
  container.dataset.followTail = String(container.scrollHeight - container.scrollTop - container.clientHeight < 120);
}
function scrollIfNearBottom(container = $("#messages")) {
  if (container && container.dataset.followTail !== "false") container.scrollTop = container.scrollHeight;
}
function completedTurnOutcome(payload, failure, stopped) {
  if (payload.aborted || stopped) return { ok: false, reason: "当前轮已停止，待发消息保持暂停。" };
  if (failure) return { ok: false, reason: failure };
  return { ok: true };
}
function failedTurnOutcome(error) {
  if (error.name === "AbortError") return { ok: false, reason: "当前轮已停止，队列已暂停。" };
  return { ok: false, reason: error.message || "连接中断，队列已暂停。" };
}
async function sendTurn(text) {
  const ctx = { sessionId: state.sessionId, messages: state.messages };
  const onScreen = () => state.sessionId === ctx.sessionId;
  const patchDom = fn => { if (onScreen()) fn(); };
  const startedAt = Date.now();
  const runStats = sessionStats(ctx.sessionId);
  runStats.turns += 1;
  const turnModel = state.selectedModel;
  state.activeModel = turnModel;
  state.stopRequested = false;
  state.busy = true;
  syncModelPickers();
  const container = $("#messages");
  if (container) container.dataset.followTail = "true";
  const userBlock = { kind: "user", text };
  ctx.messages.push(userBlock);
  patchDom(() => appendBlock(userBlock));
  let assistant = null;
  let reasoning = null;
  let frame = 0;
  let completed = false;
  let failure = "";
  let outcome = { ok: false, reason: "本轮未完成，队列已暂停。" };
  const flush = () => {
    frame = 0;
    if (assistant) setBubbleText(assistant, assistant.text);
    if (reasoning) updateReasoning(reasoning);
    scrollIfNearBottom();
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(flush); };
  const ensureAssistant = () => {
    if (assistant) return;
    assistant = { kind: "assistant", text: "" };
    ctx.messages.push(assistant);
    patchDom(() => appendBlock(assistant));
  };
  const ensureReasoning = () => {
    if (reasoning) return;
    reasoning = { kind: "reasoning", text: "", status: "streaming" };
    const index = assistant ? ctx.messages.indexOf(assistant) : -1;
    if (index < 0) ctx.messages.push(reasoning);
    else ctx.messages.splice(index, 0, reasoning);
    if (!onScreen()) return;
    const node = appendBlock(reasoning);
    if (node && assistant?.node?.parentNode === node.parentNode) assistant.node.before(node);
  };
  const finishStep = (status = "done") => {
    if (frame) cancelAnimationFrame(frame);
    if (reasoning) reasoning.status = status;
    if (assistant) assistant.done = true;
    flush();
    assistant = null;
    reasoning = null;
  };
  const addStatus = block => { ctx.messages.push(block); patchDom(() => appendBlock(block)); };
  state.controller = new AbortController();
  try {
    const headers = { "content-type": "application/json" };
    const viaCookie = !state.token;
    if (state.token) headers.authorization = "Bearer " + state.token;
    else headers["x-thu-csrf"] = "1";
    const response = await fetch(endpoint("/api/chat"), {
      method: "POST", headers,
      body: JSON.stringify({ text, sessionId: state.sessionId || undefined, model: turnModel || undefined }),
      signal: state.controller.signal,
      credentials: viaCookie ? "same-origin" : "omit",
    });
    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => ({}));
      throw Object.assign(new Error(data?.error?.message || `对话失败（HTTP ${response.status}）`), { code: data?.error?.code });
    }
    for await (const { event, payload } of readChatEvents(response.body)) {
      switch (event) {
        case "ready": {
        const wasCurrent = onScreen();
        ctx.sessionId = payload.sessionId ?? ctx.sessionId;
        if (wasCurrent) state.sessionId = ctx.sessionId;
        break;
      }
        case "token":
          if (typeof payload.text !== "string") break;
          ensureAssistant();
          assistant.text += payload.text;
          if (reasoning) reasoning.status = "done";
          schedule();
          break;
        case "reasoning":
          if (typeof payload.text !== "string" || !payload.text) break;
          ensureReasoning();
          reasoning.text += payload.text;
          reasoning.status = "streaming";
          schedule();
          break;
        case "message":
          if (payload.role !== "assistant") break;
          if (payload.reasoning) { ensureReasoning(); reasoning.text = payload.reasoning; }
          if (payload.content) { ensureAssistant(); assistant.text = payload.content; }
          if (payload.aborted || payload.interrupted) failure = payload.aborted ? "当前轮已停止。" : "当前轮已中断。";
          finishStep(payload.aborted ? "stopped" : payload.interrupted ? "error" : "done");
          break;
        case "tool": {
          if (payload.phase === "start") {
            const card = { kind: "tool", name: payload.name, args: payload.args, state: "running" };
          ctx.messages.push(card);
          patchDom(() => appendBlock(card));
          } else {
            const card = [...ctx.messages].reverse().find(b => b.kind === "tool" && b.name === payload.name && b.state === "running");
            if (card) {
              card.state = payload.ok ? "done" : "failed";
              card.result = payload.ok ? payload.result : undefined;
              card.error = payload.ok ? undefined : payload.error;
              attachJob(card, true);
              applyToolState(card);
              jobPoller.sync();
              if (["workspace_initialize", "workspace_sync"].includes(card.name)) void loadWorkspaceStorage();
            }
          }
          scrollIfNearBottom();
          break;
        }
        case "confirm": {
          const card = { kind: "confirm", callId: payload.callId, name: payload.name, args: payload.args, risk: payload.risk };
          state.messages.push(card);
          appendBlock(card);
          break;
        }
        case "notice":
          addStatus({ kind: "notice", message: payload.message || payload.code });
          break;
        case "error":
          failure = payload.message || "当前轮失败。";
          finishStep("error");
          addStatus({ kind: "error", code: payload.code, message: payload.message || "本轮失败。" });
          break;
        case "done": {
          state.sessionId = payload.sessionId || state.sessionId;
          if (payload.usage) {
            const prompt = Number(payload.usage.prompt_tokens) || 0;
            const completion = Number(payload.usage.completion_tokens) || 0;
            const cached = Number(payload.usage.prompt_tokens_details?.cached_tokens) || 0;
            runStats.steps = Number(payload.steps) || runStats.steps;
            runStats.totalTokens = Number(payload.usage.total_tokens) || prompt + completion;
            runStats.cachePct = prompt ? (cached / prompt) * 100 : undefined;
            const seconds = Math.max(0.001, (Date.now() - startedAt) / 1000);
            runStats.rate = completion ? completion / seconds : runStats.rate;
          } else if (payload.steps) {
            runStats.steps = Number(payload.steps);
          }
          patchDom(refreshStats);
          finishStep(payload.aborted ? "stopped" : "done");
          completed = true;
          outcome = completedTurnOutcome(payload, failure, state.stopRequested);
          break;
        }
      }
    }
    if (!completed) throw Object.assign(new Error("连接中断，已保留收到的内容，请重试。"), { code: "STREAM_INTERRUPTED" });
  } catch (e) {
    outcome = failedTurnOutcome(e);
    finishStep(e.name === "AbortError" ? "stopped" : "error");
    if (e.name !== "AbortError") addStatus({ kind: "error", code: e.code, message: e.message || "对话中断。" });
  } finally {
    finishStep();
    state.busy = false;
    state.activeModel = "";
    state.stopRequested = false;
    state.controller = null;
    syncModelPickers();
    scrollIfNearBottom();
    void loadSessions();
    // 一轮对话里的工具调用可能改了登录态（登录、取消预约、切换服务）：结束后重新核验，
    // 否则界面会一直显示旧状态，和 agent 刚查到的结果对不上。
    void verifyAuthentication();
  }
  return outcome;
}
/* ---------------- 其它视图 ---------------- */
function sessionsView() {
  const wrap = el("div", { class: "stack sessions-view", "aria-busy": "false" });
  wrap.append(
    el("div", { class: "row between" }, [
      el("h2", { text: "会话" }),
      el("button", {
        class: "ghost",
        type: "button",
        text: "新对话",
        disabled: hasQueuedWork(),
        onclick: startNewConversation,
      }),
    ]),
  );
  // 队列暂停时把“继续发送”摆出来：否则用户只能翻回输入区上方才能恢复。
  const stalled = turnQueue.snapshot();
  if (stalled.paused && stalled.pending.length)
    wrap.append(el("div", { class: "row between" }, [
      el("p", { class: "small muted", text: `暂停中：${stalled.pending.length} 条消息未发送（${stalled.paused}）。` }),
      el("button", { class: "ghost", type: "button", text: "继续发送", onclick: () => { turnQueue.resume(); void turnQueue.drain(); } }),
    ]));
  const search = el("input", { type: "search", placeholder: "搜索会话标题…", "aria-label": "搜索会话" });
  const list = el("div", { class: "list" });
  wrap.append(search, list);
  const draw = () => {
    clear(list);
    const keyword = search.value.trim().toLowerCase();
    const matched = state.sessions.filter(
      (session) => !keyword || String(session.title || "").toLowerCase().includes(keyword),
    );
    if (!matched.length) {
      list.append(
        el("div", { class: "empty", text: keyword ? "没有匹配的会话。" : "还没有历史会话。" }),
      );
      return;
    }
    for (const session of matched) list.append(sessionRow(session));
  };
  search.addEventListener("input", draw);
  wrap.updateSessions = () => {
    if (!list.querySelector(".session-row > input")) draw();
  };
  draw();
  return wrap;
}
function sessionRow(session) {
  const row = el("div", { class: "session-row" });
  const open = el("button", { class: "item", type: "button" }, [
    el("span", { class: "grow stack" }, [
      el("span", { class: "item-title", text: session.title || "未命名对话" }),
      el("span", {
        class: "small muted",
        text: new Date(session.updatedAt).toLocaleString() + " · " + session.messageCount + " 条",
      }),
    ]),
  ]);
  open.addEventListener("click", event => openSavedSession(session.id, event.currentTarget));
  const startRename = () => {
    clear(row);
    const input = el("input", {
      type: "text",
      value: session.title || "",
      maxlength: "80",
      "aria-label": "会话标题",
    });
    const save = el("button", {
      class: "primary",
      type: "button",
      text: "保存",
      onclick: async () => {
        try {
          await api("/api/sessions/" + session.id, { method: "PATCH", body: { title: input.value } });
          await loadSessions();
          render();
        } catch (e) {
          toast(e.message);
        }
      },
    });
    const cancel = el("button", { class: "ghost", type: "button", text: "取消", onclick: () => render() });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") void save.click();
      if (event.key === "Escape") cancel.click();
    });
    row.append(input, save, cancel);
    input.focus();
    input.select();
  };
  const rename = el("button", {
    class: "ghost",
    type: "button",
    text: "重命名",
    onclick: (event) => {
      event.stopPropagation();
      startRename();
    },
  });
  const remove = el("button", {
    class: "ghost danger",
    type: "button",
    text: "删除",
    onclick: async (event) => {
      event.stopPropagation();
      try {
        await api("/api/sessions/" + session.id, { method: "DELETE" });
        if (state.sessionId === session.id) {
          state.sessionId = null;
          state.messages = [];
        }
        await loadSessions();
        render();
      } catch (e) {
        toast(e.message);
      }
    },
  });
  row.append(open, rename, remove);
  return row;
}
/**
 * 刷新页面后继续跟正在跑的登录任务：只在第一次进服务页时拉一次，
 * 同一个 jobId 不重复跟随（避免多个轮询器互相覆盖提示）。
 */
const followedJobs = new Set();
async function resumeRunningJobs(connection) {
  let data;
  try { data = await api("/api/jobs"); } catch { return; }
  for (const job of data?.jobs || []) {
    if (!["queued", "running"].includes(job.status)) continue;
    if (!["cloud", "hetang", "learnx"].includes(job.service)) continue;
    if (followedJobs.has(job.id)) continue;
    followedJobs.add(job.id);
    state.authNotices[job.service] = { text: job.status === "queued" ? "登录任务已提交，正在启动浏览器…" : "登录任务运行中…", jobId: job.id };
    void followLoginJob(job.id, job.service, connection)
      .catch(error => { state.authNotices[job.service] = { error: true, text: "登录任务未完成：" + (error?.message || "请稍后重试。") }; })
      .finally(() => { followedJobs.delete(job.id); updateAuthPanels(); });
  }
  updateAuthPanels();
}
function updateAuthPanels() {
  for (const panel of document.querySelectorAll(".auth-panel")) panel.draw();
}
async function verifyAuthentication() {
  if (state.authChecking) return;
  state.authChecking = true;
  updateAuthPanels();
  try {
    const data = await api("/api/auth/status");
    if (!data.services || typeof data.services !== "object") throw new Error("认证状态响应无效，请重试核验。");
    state.meta = { ...state.meta, services: data.services };
    state.authError = "";
    for (const [name, value] of Object.entries(data.services)) {
      if (authPresentation(value).state === "ready") delete state.authNotices[name];
    }
    await loadWorkspaceStorage();
  } catch (error) { state.authError = "核验失败：" + error.message; }
  finally { state.authChecking = false; updateAuthPanels(); }
}
/** 关闭运行实例上打开过的登录/预约窗口，释放浏览器占用；远程用户也能收尾。 */
async function closeBrowserWindows() {
  try {
    await apiWithTimeout("/api/tools/campus_browser_close", { method: "POST", body: {} }, 20000);
  } catch (error) {
    toast("关闭登录窗口失败：" + (error?.message || "请稍后重试。"));
    return false;
  }
  for (const name of Object.keys(state.authNotices)) delete state.authNotices[name];
  updateAuthPanels();
  await verifyAuthentication();
  return true;
}
function loginFailure(code) {
  const messages = {
    BROWSER_ACCOUNT_REQUIRED: "请先在清华账号中保存账号，再打开登录窗口。",
    BROWSER_BUSY: "另一个浏览器任务正在运行，请先完成或关闭该窗口后重试。",
    BROWSER_INSTALL_FAILED: "浏览器安装失败，请检查网络后重试。",
    BROWSER_RUNTIME_INVALID: "浏览器运行时不可用，请修复安装后重试。",
    WORKER_START: "无法启动登录进程，请重试。",
  };
  const error = new Error(messages[code] || "登录任务未完成（" + code + "），请重试。");
  error.code = code;
  return error;
}
function checkLoginConnection(connection) {
  if (state.base !== connection.base || state.token !== connection.token)
    throw loginFailure("LOGIN_TARGET_CHANGED");
}
function loginJobProgress(result, name) {
  const job = result.job;
  if (!result.found || !job) throw loginFailure("LOGIN_JOB_NOT_FOUND");
  if (job.service && job.service !== name) throw loginFailure("LOGIN_JOB_MISMATCH");
  if (job.status === "complete") return { done: true };
  if (["failed", "stopped", "interrupted"].includes(job.status))
    throw loginFailure(/^[A-Z_]{1,64}$/.test(job.error || "") ? job.error : "LOGIN_" + job.status.toUpperCase());
  if (!["queued", "running"].includes(job.status)) throw loginFailure("LOGIN_JOB_INVALID");
  if (job.phase === "downloading") return { text: "正在安装登录浏览器，请稍候…" };
  return { text: job.status === "queued" ? "登录任务已提交，正在启动浏览器…" : "登录任务运行中，请在运行时所在电脑的浏览器完成登录。" };
}
async function followLoginJob(id, name, connection) {
  for (let attempt = 0; attempt < 900; attempt++) {
    checkLoginConnection(connection);
    const result = await api("/api/jobs/" + encodeURIComponent(id));
    checkLoginConnection(connection);
    const progress = loginJobProgress(result, name);
    if (progress.done) return;
    // 保留 jobId：行内“取消任务”按钮要在整段跟随期间都在。
    state.authNotices[name] = { ...progress, jobId: id };
    updateAuthPanels();
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw loginFailure("LOGIN_WAIT_TIMEOUT");
}
const DIRECT_LOGIN = { learnx: "/api/auth/learnx", seat: "/api/seat/login", sports: "/api/sports/login" };
// 人工验证窗口只会开在运行实例那台电脑上；远程浏览器看不到，也不该把“已打开”当成成功。
function localClient() {
  const flag = state.meta?.security?.localClient;
  if (typeof flag === "boolean") return flag;
  return ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
}
function remoteManualText(name) {
  const label = name === "seat" ? "图书馆座位" : name === "sports" ? "体育场馆" : "该服务";
  const local = "http://127.0.0.1" + (location.port ? ":" + location.port : "");
  return "人工验证只能在运行实例的电脑上完成：请在那台电脑打开 " + local + "，登录" + label + "完成验证，再回到这里点「核验登录状态」。";
}
async function apiWithTimeout(path, options, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try { return await api(path, { ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}
/** 登录请求可能因为浏览器被占用而排队；轮询队列快照，把占用者与排位写进该行提示。 */
function watchBrowserHolder(name) {
  let stopped = false;
  let timer = 0;
  const tick = async () => {
    if (stopped) return;
    try {
      const snapshot = await api("/api/browser-state");
      if (stopped) return;
      if (snapshot?.active) {
        const ahead = Number(snapshot.waiting) > 0 ? `，前面还有 ${snapshot.waiting} 个任务` : "";
        state.authNotices[name] = { text: `正在等待浏览器：${snapshot.active} 占用中${ahead}。` };
        updateAuthPanels();
      }
    } catch { /* 快照只是提示，失败不影响登录本身 */ }
    if (!stopped) timer = setTimeout(tick, 2000);
  };
  timer = setTimeout(tick, 600);
  return { stop() { stopped = true; clearTimeout(timer); } };
}
async function loginService(name, manual, connection) {
  try {
    if (DIRECT_LOGIN[name] && !manual) {
      // 浏览器被占用时请求会排队，先把“现在谁在占着”告诉用户；轮询在请求结束后停掉。
      const watch = watchBrowserHolder(name);
      try {
        await apiWithTimeout(DIRECT_LOGIN[name], { method: "POST" }, 65000);
      } finally { watch.stop(); }
      checkLoginConnection(connection);
      state.authNotices[name] = { text: "已提交登录，正在核验。" };
      // 直接登录返回就代表会话已经就绪：立刻核验并重绘，不要等用户手动刷新。
      await verifyAuthentication();
      return;
    }
    if (manual && (name === "seat" || name === "sports")) {
      if (!localClient()) {
        state.authNotices[name] = { text: remoteManualText(name), manual: true };
        return;
      }
      try {
        await apiWithTimeout("/api/tools/campus_browser_open", { method: "POST", body: { service: name } }, 20000);
      } catch (error) {
        state.authNotices[name] = { error: true, manual: true, text: "打开人工验证窗口未完成：" + (error.name === "AbortError" ? "等待超时，请到运行实例的电脑上操作。" : error.message) };
        return;
      }
      checkLoginConnection(connection);
      state.authNotices[name] = { text: "已在运行实例的电脑上打开验证窗口，完成后点「核验登录状态」。", manual: true };
      return;
    }
    const result = await apiWithTimeout("/api/services/login", { method: "POST", body: { service: name } }, 65000);
    if (result.job?.status === "busy") throw loginFailure("BROWSER_BUSY");
    if (typeof result.jobId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(result.jobId)) throw loginFailure("LOGIN_JOB_MISSING");
    await followLoginJob(result.jobId, name, connection);
    state.meta = { ...state.meta, services: { ...state.meta?.services, [name]: { state: "unverified", verified: false } } };
    state.authNotices[name] = { text: "登录任务已结束，请点击“核验登录状态”确认结果。" };
    if (name === "cloud") { state.workspaceStorageError = "云盘登录任务已结束，请重新核验工作区。"; updateStoragePanels(); }
  } catch (error) {
    if (error.code === "LOGIN_TARGET_CHANGED" || state.base !== connection.base || state.token !== connection.token) return;
    const manualCodes = new Set(["CAS_CAPTCHA_REQUIRED", "SEAT_LOGIN_UNCONFIRMED", "SPORTS_MANUAL_VERIFICATION"]);
    state.authNotices[name] = { error: true, text: "登录未完成：" + error.message, code: error.code,
      manual: !!DIRECT_LOGIN[name] && manualCodes.has(error.code) };
  }
}
async function openLogin(name, manual = false) {
  if (state.authLoginBusy) return;
  const connection = { base: state.base, token: state.token };
  state.authLoginBusy = name;
  state.authNotices[name] = { text: "正在提交登录任务…" };
  updateAuthPanels();
  try {
    await loginService(name, manual, connection);
    if (DIRECT_LOGIN[name] && !manual && state.base === connection.base && state.token === connection.token && !state.authNotices[name]?.error) await verifyAuthentication();
  } finally { state.authLoginBusy = ""; updateAuthPanels(); }
}
function accountCard() {
  const card = el("section", { class: "card stack account-card" });
  const batchNotice = state.authNotices.all;
  if (batchNotice) card.append(el("p", { class: "error", role: "alert", text: batchNotice.text }));
  const status = el("p", { class: "small" });
  const username = el("input", { type: "text", placeholder: "学号或用户名", "aria-label": "清华账号", autocomplete: "username", spellcheck: "false" });
  const password = el("input", { type: "password", placeholder: "统一身份认证密码", "aria-label": "清华账号密码", autocomplete: "current-password" });
  const errorNode = el("p", { class: "error inline-error", role: "alert", hidden: true });
  const describe = data => {
    status.textContent = data.configured ? `已配置 · ${data.masked}` : "未配置";
  };
  const loginButton = el("button", {
    class: "primary", type: "button", text: "保存并登录",
    onclick: event => {
      // 必须先同步占位再进异步流程：否则并发点击会在 await 之前都看到“空闲”。
      if (state.authLoginBusy) return;
      state.authLoginBusy = "all";
      updateAuthPanels();
      return runAction(event.currentTarget, async () => {
      const connection = { base: state.base, token: state.token };
      delete state.authNotices.all;
      updateAuthPanels();
      try {
        if (username.value.trim() || password.value) {
          const target = new URL(endpoint("/api/account"), location.origin);
          const isLocal = url => url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
          const securePage = new URL(location.origin).protocol === "https:";
          if (!(securePage && target.protocol === "https:") && !(isLocal(target) && target.origin === location.origin)) {
            password.value = "";
            throw new Error("请通过HTTPS或本机回环地址配置清华账号，密码未发送。");
          }
          describe(await api("/api/account", { method: "PUT", body: { username: username.value.trim(), password: password.value } }));
          password.value = "";
        }
        // 一次请求交给服务端统一编排：每个服务独立成败，按状态给出下一步。
        for (const name of Object.keys(DIRECT_LOGIN)) {
          if (authPresentation(state.meta?.services?.[name]).state === "ready") continue;
          state.authNotices[name] = { text: "登录中…" };
        }
        updateAuthPanels();
        const skip = Object.keys(DIRECT_LOGIN).filter(name => authPresentation(state.meta?.services?.[name]).state === "ready");
        const batch = await apiWithTimeout("/api/account/login", { method: "POST", body: { skip, services: ["learnx", "seat", "sports", "cloud", "hetang", "madmodel"] } }, 180000);
        checkLoginConnection(connection);
        const queued = [];
        for (const [name, item] of Object.entries(batch?.results || {})) {
          if (name === "madmodel") {
            // MadModel 的授权窗口只能本人操作：这里只显示结论与下一步，不自动开窗。
            state.authNotices[name] = item.ok
              ? { text: "已登录。" }
              : { error: true, code: item.code, text: item.message || "MadModel 需要在本机完成一次授权登录。" };
            continue;
          }
          if (name === "cloud" || name === "hetang") {
            // 走 worker 任务的服务：提交成功就继续跟进度，不再重复点登录。
            if (item.state === "queued" && item.jobId) { state.authNotices[name] = { text: "登录任务已提交，正在运行…" }; queued.push([name, item.jobId]); }
            else if (!item.ok) state.authNotices[name] = { error: true, code: item.code, text: "登录未完成：" + (item.message || item.code || "请重试。") };
            else state.authNotices[name] = { text: "已登录。" };
            continue;
          }
          if (!DIRECT_LOGIN[name]) continue;
          if (item.state === "timeout") {
            state.authNotices[name] = { error: true, code: item.code, text: "登录超时：" + (item.message || "请稍后重试。") };
            continue;
          }
          state.authNotices[name] = item.ok
            ? { text: item.alreadyLoggedIn ? "已登录，无需重复登录。" : "已登录。" }
            : { error: true, code: item.code, text: "登录未完成：" + (item.message || item.code || "请重试。"),
                manual: ["CAS_CAPTCHA_REQUIRED", "SEAT_LOGIN_UNCONFIRMED", "SPORTS_MANUAL_VERIFICATION"].includes(item.code) };
        }
        for (const [name, jobId] of queued) {
          state.authNotices[name] = { ...(state.authNotices[name] || {}), jobId };
          void followLoginJob(jobId, name, connection).catch(error => {
            state.authNotices[name] = { error: true, text: "登录任务未完成：" + (error?.message || "请稍后重试。") };
            updateAuthPanels();
          });
        }
        if (batch?.needsManual?.length)
          state.authNotices.all = { error: true, text: "学校统一身份认证要求人工验证，其余服务未自动登录；请先在运行实例上完成验证再重试。" };
        // 账号卡与提示都是整页渲染出来的，updateAuthPanels 只刷新服务面板。
        render();
        await verifyAuthentication();
      } finally { state.authLoginBusy = ""; updateAuthPanels(); }
      }, { pending: "登录中…", errorNode });
    },
  });
  const clearButton = el("button", {
    class: "ghost", type: "button", text: "清除账号",
    onclick: event => runAction(event.currentTarget, async () => {
      const data = await api("/api/account", { method: "DELETE" });
      describe(data);
      return data;
    }, { pending: "清除中…", errorNode }),
  });
  void api("/api/account").then(data => { if (status.isConnected) describe(data); }).catch(() => { if (status.isConnected) status.textContent = "账号状态读取失败，可重试"; });
  card.append(
    el("h3", { text: "清华账号" }),
    status,
    el("p", { class: "small muted", text: "用于登录网络学堂、云盘、雨课堂等校园站点。密码只保存在运行实例的本机账号文件里，登录时由它提交给学校统一身份认证；点“清除账号”可删除。这不是上面应用登录的密码。" }),
    el("label", { class: "field" }, [el("span", { text: "学号" }), username]),
    el("label", { class: "field" }, [el("span", { text: "密码" }), password]),
    el("div", { class: "settings-actions" }, [loginButton, clearButton]),
    errorNode,
  );
  return card;
}

function servicesView() {
  const wrap = el("div", { class: "stack" });
  const panel = el("div", { class: "stack auth-panel" });
  const labels = { learnx: "网络学堂", cloud: "清华云盘", hetang: "荷塘雨课堂", madmodel: "MadModel模型", seat: "图书馆座位", sports: "体育场馆", gitlab: "GitLab" };
  panel.draw = () => {
    clear(panel);
    panel.append(el("div", { class: "auth-header" }, [
      el("h2", { text: "服务状态" }),
      el("div", { class: "auth-actions" }, [
        el("button", {
          class: "ghost", type: "button", text: "关闭登录窗口",
          title: "关闭本机打开过的登录/预约窗口，释放浏览器占用",
          onclick: () => { void closeBrowserWindows(); },
        }),
        el("button", { class: "ghost", type: "button", text: state.authChecking ? "核验中…" : "核验登录状态", disabled: state.authChecking, onclick: verifyAuthentication }),
      ]),
    ]));
    if (state.authChecking) panel.append(el("p", { class: "small muted", role: "status", text: "正在核验全部服务；浏览器被占用时最多等待 45 秒。" }));
    if (state.authError) panel.append(el("div", { class: "error", role: "alert", text: state.authError }));
    // 每种状态对应的下一步，只补一句能照着做的话，正常状态不堆说明。
    const nextStep = {
      unverified: "还没有核验过：点上方“核验登录状态”，或右侧登录一次。",
      unknown: "最近一次核验没拿到可用结果：稍后重试，或重新登录。",
      mock: "当前显示的是模拟数据，不代表真实登录状态。",
    };
    const describeSource = source => /^protected-api:/.test(source) ? "受保护接口核验" : /^tool:/.test(source) ? "工具调用核验" : source;
    for (const [name, label] of Object.entries(labels)) {
      const info = authPresentation(state.meta?.services?.[name], { checking: state.authChecking, stale: !!state.authError });
      const row = el("section", { class: "auth-service", dataset: { service: name } }, [
        el("div", { class: "auth-service-main" }, [el("span", { class: "item-title", text: label }), el("span", { class: "state", dataset: { s: info.state }, text: info.label })]),
      ]);
      // 一行的操作按钮统一放进同一列：以前每个 button 都钉在 grid-column:2 / row:1，
      // 出现第二个按钮（如“取消任务”+“关闭占用窗口”）时就会叠在一起。
      const actions = el("div", { class: "auth-service-actions" });
      row.append(actions);
      // 已经有受保护接口核验通过的状态时，不再把旧的登录失败提示摆在旁边。
      if (info.verified) delete state.authNotices[name];
      const notice = info.verified ? null : state.authNotices[name];
      if (name !== "gitlab") {
        actions.append(el("button", { class: "ghost", type: "button", text: notice?.manual ? "人工验证" : state.authLoginBusy === name ? "登录中…" : "登录",
          disabled: !!state.authLoginBusy || state.authChecking, onclick: () => openLogin(name, !!notice?.manual) }));
      } else if (!info.verified) {
        // GitLab 用访问令牌而不是统一身份认证；入口在设置里，这里给出可点的下一步。
        actions.append(el("button", { class: "ghost", type: "button", text: "配置访问令牌", onclick: () => {
          state.view = "settings";
          render();
          requestAnimationFrame(() => document.querySelector(".settings-gitlab")?.scrollIntoView({ block: "start" }));
        } }));
      }
      if (notice) row.append(el("div", { class: "auth-notice " + (notice.error ? "error" : ""), role: notice.error ? "alert" : "status", text: notice.text }));
      // 正在跟随的 worker 任务：给一个明确的取消入口，而不是只能干等。
      if (notice?.jobId && !notice.error)
        actions.append(el("button", {
          class: "ghost", type: "button", text: "取消任务",
          onclick: async event => {
            const button = event.currentTarget;
            button.disabled = true;
            try {
              await api("/api/jobs/" + encodeURIComponent(notice.jobId) + "/cancel", { method: "POST", body: {} });
              state.authNotices[name] = { text: "已请求取消，等待任务收尾。" };
            } catch (error) {
              state.authNotices[name] = { error: true, text: "取消未成功：" + (error?.message || "请稍后重试。") };
            }
            button.disabled = false;
            updateAuthPanels();
          },
        }));
      // 浏览器被占用时，“先关闭窗口”必须是一个能点的动作，而不是一句让远程用户无从下手的话。
      if (notice?.code === "BROWSER_BUSY")
        actions.append(el("button", { class: "ghost", type: "button", text: "关闭占用窗口并重试", onclick: () => { void closeBrowserWindows(); } }));
      const hint = nextStep[info.state];
      if (hint) row.append(el("div", { class: "small muted auth-hint", text: hint }));
      const record = el("details", { class: "auth-evidence" }, [el("summary", { text: "核验记录" })]);
      if (info.checkedAt) record.append(el("div", { class: "small", text: "最近核验：" + new Date(info.checkedAt).toLocaleString() }));
      if (info.source) record.append(el("div", { class: "small", text: "核验方式：" + describeSource(info.source) }));
      if (!info.checkedAt && !info.source && !info.code) record.append(el("div", { class: "small", text: "还没有核验记录。" }));
      if (info.source || info.code) {
        const raw = el("details", { class: "auth-diagnostic" }, [el("summary", { class: "small", text: "诊断详情" })]);
        if (info.source) raw.append(el("div", { class: "small", text: "来源：" + info.source }));
        if (info.code) raw.append(el("div", { class: "small", text: "状态码：" + info.code }));
        record.append(raw);
      }
      row.append(record);
      panel.append(row);
    }
  };
  panel.draw();
  wrap.append(accountCard(), panel, keepAliveCard());
  // 刷新后接着跟已有任务：只对当前连接做一次。
  if (!state.resumeJobsDone) {
    state.resumeJobsDone = true;
    void resumeRunningJobs({ base: state.base, token: state.token });
  }
  return wrap;
}
const SERVICE_LABEL = { learnx: "网络学堂", cloud: "云盘", hetang: "雨课堂", madmodel: "MadModel", seat: "图书馆" };
function keepAliveCard() {
  const card = el("div", { class: "card stack" }, [el("h3", { text: "会话保活自检" })]);
  const body = el("div", { class: "stack" });
  card.append(body);
  const draw = (data) => {
    clear(body);
    const minutes = Math.round((data.intervalMs || 0) / 60000);
    body.append(
      el("div", {
        class: "muted small",
        text: data.enabled
          ? `每 ${minutes} 分钟自检一次${data.restoreExpired ? "，过期时自动尝试恢复" : "，只记录不恢复"}`
          : "自检已关闭",
      }),
    );
    if (data.lastRunAt)
      body.append(
        el("div", { class: "muted small", text: `上次执行：${new Date(data.lastRunAt).toLocaleString()}` }),
      );
    if (data.nextRunAt)
      body.append(
        el("div", { class: "muted small", text: `下次执行：${new Date(data.nextRunAt).toLocaleString()}` }),
      );
    const runButton = el("button", {
      class: "ghost",
      type: "button",
      text: data.running ? "自检中…" : "立即自检",
      disabled: !!data.running,
      onclick: async () => {
        runButton.disabled = true;
        runButton.textContent = "自检中…";
        try {
          draw(await api("/api/keepalive/run", { method: "POST", body: {} }));
          toast("自检已完成");
        } catch (e) {
          toast(e.message);
          runButton.disabled = false;
          runButton.textContent = "立即自检";
        }
      },
    });
    body.append(runButton);
    const history = data.history || [];
    if (!history.length) {
      body.append(el("div", { class: "empty", text: "还没有自检记录。" }));
      return;
    }
    const timeline = el("div", { class: "timeline" });
    for (const entry of history) timeline.append(timelineItem(entry));
    body.append(timeline);
  };
  api("/api/keepalive")
    .then(draw)
    .catch((e) => body.append(el("div", { class: "empty", text: e.message })));
  return card;
}
function timelineItem(entry) {
  const states = Object.entries(entry.services || {})
    .map(([name, value]) => `${SERVICE_LABEL[name] || name} ${authPresentation(entry.serviceEvidence?.[name] || value).label}`)
    .join(" · ");
  const trigger = { startup: "启动", timer: "定时", api: "手动" }[entry.trigger] || entry.trigger;
  const verified = Object.keys(entry.services || {}).length > 0 && Object.keys(entry.services).every(name => authPresentation(entry.serviceEvidence?.[name]).verified);
  const item = el("div", { class: "timeline-item", dataset: { ok: entry.ok !== false && verified ? "good" : "bad" } }, [
    el("div", {
      class: "timeline-time",
      text: `${new Date(entry.at).toLocaleString()}（${sinceText(entry.at)}） · ${trigger} · ${entry.durationMs || 0}ms`,
      title: `接口返回 ${entry.at}（UTC ISO），此处按本机时区显示`,
    }),
    el("div", { class: "small", text: states || "无服务状态" }),
  ]);
  for (const action of entry.actions || [])
    item.append(
      el("div", {
        class: "small",
        text:
          action.action === "skipped"
            ? `${SERVICE_LABEL[action.service] || action.service} 过期但未恢复`
            : `${SERVICE_LABEL[action.service] || action.service} ${action.ok ? "恢复请求已完成" : `恢复尝试失败（${action.code || "未知原因"}）`}`,
      }),
    );
  return item;
}
function toolsView() {
  const wrap = el("div", { class: "stack" });
  const search = el("input", { type: "search", placeholder: "搜索工具名或描述…" });
  const list = el("div", { class: "list" });
  wrap.append(el("h2", { text: "工具" }), search, list);
  const draw = () => {
    clear(list);
    const keyword = search.value.trim().toLowerCase();
    const matched = state.tools.filter(
      (tool) =>
        !keyword ||
        tool.name.toLowerCase().includes(keyword) ||
        (tool.description || "").toLowerCase().includes(keyword),
    );
    if (!matched.length) return list.append(el("div", { class: "empty", text: "没有匹配的工具。" }));
    for (const tool of matched) list.append(toolItem(tool));
  };
  search.addEventListener("input", draw);
  if (!state.tools.length) {
    list.append(el("div", { class: "empty", text: "加载中…" }));
    api("/api/tools")
      .then((data) => {
        state.tools = data.tools || [];
        draw();
      })
      .catch((e) => {
        clear(list).append(el("div", { class: "empty", text: e.message }));
      });
  } else draw();
  return wrap;
}
function toolItem(tool) {
  const details = el("details", { class: "card" });
  const summary = el("summary", { class: "row between" });
  summary.append(
    el("span", { class: "tool-name", text: tool.name }),
    el("span", {
      class: "state",
      dataset: { s: tool.readOnly ? "ready" : "unknown" },
      text: tool.readOnly ? "只读" : "写入",
    }),
  );
  details.append(summary, el("p", { class: "small muted", text: tool.description || "无描述" }));
  const form = el("form", { class: "stack" });
  const properties = tool.inputSchema?.properties || {};
  const required = new Set(tool.inputSchema?.required || []);
  const inputs = {};
  for (const [key, schema] of Object.entries(properties)) {
    const label = el("label", { class: "field" });
    label.append(el("span", { text: key + (required.has(key) ? " *" : "") }));
    let input;
    if (Array.isArray(schema.enum))
      input = el(
        "select",
        {},
        [el("option", { value: "", text: "（不填）" })].concat(
          schema.enum.map((value) => el("option", { value, text: String(value) })),
        ),
      );
    else if (schema.type === "boolean") input = el("input", { type: "checkbox" });
    else if (schema.type === "number" || schema.type === "integer") input = el("input", { type: "number" });
    else if (schema.type === "array") input = el("input", { type: "text", placeholder: "多个值用英文逗号分隔" });
    else input = el("input", { type: "text", placeholder: schema.description || "" });
    inputs[key] = { input, schema };
    label.append(input);
    form.append(label);
  }
  const output = el("pre", {});
  const workspaceTool = tool.service === "workspace" || tool.name.startsWith("workspace_");
  const submit = el("button", { class: "primary", type: "submit", text: workspaceTool ? "在对话中使用" : "调用" });
  form.append(submit, output);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const args = {};
    for (const [key, { input, schema }] of Object.entries(inputs)) {
      if (schema.type === "boolean") args[key] = input.checked;
      else if (input.value !== "") {
        if (schema.type === "number" || schema.type === "integer") args[key] = Number(input.value);
        else if (schema.type === "array") args[key] = input.value.split(",").map((v) => v.trim()).filter(Boolean);
        else args[key] = input.value;
      }
    }
    if (workspaceTool) {
      useInChat(`请使用工具${tool.name}，参数：${JSON.stringify(args)}。需要执行或导入时请先展示风险并等待我的确认。`);
      return;
    }
    submit.disabled = true;
    output.textContent = "调用中…";
    const callTool = token => api(`/api/tools/${tool.name}`, {
      method: "POST",
      body: args,
      headers: token ? { "x-campus-approval": token } : {},
    });
    try {
      const data = await callTool();
      output.textContent = pretty(data.data ?? data);
    } catch (e) {
      if (e.code !== "APPROVAL_REQUIRED") {
        output.textContent = `失败：${e.code || ""} ${e.message}`;
        return;
      }
      // 写入类工具必须由人再确认一次；确认凭证只对这次参数有效。
      output.textContent = "该工具会写入校园数据，需要确认这一次的具体调用。";
      const approve = el("button", {
        class: "primary",
        type: "button",
        text: "确认执行",
        onclick: async () => {
          approve.disabled = true;
          try {
            const issued = await api("/api/tool-approvals", { method: "POST", body: { name: tool.name, args } });
            const data = await callTool(issued.token);
            output.textContent = pretty(data.data ?? data);
            approve.remove();
          } catch (error) {
            output.textContent = `失败：${error.code || ""} ${error.message}`;
          } finally { approve.disabled = false; }
        },
      });
      form.append(approve);
    } finally {
      submit.disabled = false;
    }
  });
  details.append(form);
  return details;
}
function pairLinkRow(label, value) {
  const input = el("input", { type: "text", readonly: true, value });
  const copy = el("button", {
    class: "ghost",
    type: "button",
    text: "复制",
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(value);
        toast(`${label}链接已复制`);
      } catch {
        input.select();
        toast("已选中，请手动复制");
      }
    },
  });
  return el("div", { class: "stack", style: "gap:4px" }, [
    el("span", { class: "small muted", text: label }),
    el("div", { class: "row" }, [input, copy]),
  ]);
}
/** 相对时间：接口给的是 UTC ISO，展示按本机时区。 */
function sinceText(iso) {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "时间未知";
  const diff = Date.now() - then;
  if (diff < 0) return "刚刚";
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}
function residentCard() {
  const card = el("div", { class: "card stack" }, [el("h3", { text: "常驻运行" })]);
  const body = el("div", { class: "stack" });
  card.append(body);
  const draw = (data) => {
    clear(body);
    if (!data.supported) {
      body.append(el("div", { class: "small muted", text: "当前平台不支持自动安装" }));
      return;
    }
    const modeText = { "scheduled-task": "登录计划任务（推荐）", "startup-folder": "启动文件夹", none: "尚未安装" }[data.mode] || data.mode;
    body.append(
      el("div", { class: "row between" }, [
        el("span", { class: "small", text: `方式：${modeText}` }),
        el("span", { class: "state", dataset: { s: data.installed ? "ready" : "unknown" }, text: data.installed ? "已安装" : "未安装" }),
      ]),
    );
    if (data.task?.installed && data.task.state)
      body.append(el("div", { class: "small muted", text: `任务状态：${data.task.state}` }));
    if (data.startup?.entryPath)
      body.append(el("div", { class: "small muted", text: `启动项：${data.startup.installed ? data.startup.entryPath : "未创建"}` }));
    body.append(el("div", { class: "small muted", text: `日志：${data.logFile}` }));
    body.append(pairLinkRow("安装命令（在仓库目录执行）", data.installHint));
  };
  api("/api/service")
    .then(draw)
    .catch((e) => body.append(el("div", { class: "empty", text: e.message })));
  return card;
}
function helpPanel(diagnostics) {
  const usage = el("details", { class: "help-section" }, [
    el("summary", { text: "使用说明" }),
    el("div", { class: "stack" }, [
      el("p", { text: "Enter发送，Shift+Enter换行。切换模型自动保存；刷新列表保留草稿。" }),
      el("p", { text: "在服务页登录。密码和验证码在弹出的学校登录窗口中输入，完成后主动核验登录状态。" }),
      el("p", { text: "默认工作区位于云盘私有目录。计算状态与云盘同步分别显示；仅本地缓存或同步未确认，不代表云盘已保存。初始化和重试同步在对话中确认。" }),
      el("p", { text: "连接其它设备：生成配对码，在新设备输入服务器地址与配对码。配对码一次有效。" }),
      el("p", { text: "退出会清除本机连接令牌，再次连接需重新配对。" }),
    ]),
  ]);
  return el("details", { class: "card help-panel" }, [
    el("summary", { text: "帮助与说明" }), usage, diagnostics,
  ]);
}
function settingsSection(title, children, extra = "") {
  return el("section", { class: "settings-section " + extra }, [
    el("div", { class: "section-heading" }, [el("h3", { text: title })]),
    el("div", { class: "settings-content" }, children),
  ]);
}
function gitlabCard() {
  const status = el("p", { class: "small" });
  const baseInput = el("input", { type: "url", value: "https://git.tsinghua.edu.cn", placeholder: "https://git.tsinghua.edu.cn", "aria-label": "GitLab 地址" });
  const tokenInput = el("input", { type: "password", placeholder: "访问令牌（留空表示不修改）", "aria-label": "GitLab 访问令牌", autocomplete: "off", spellcheck: "false" });
  const outcome = el("p", { class: "small", role: "status", hidden: true });
  const errorNode = el("p", { class: "error inline-error", role: "alert", hidden: true });
  const describe = data => {
    status.textContent = data.configured
      ? `已配置 · ${data.baseUrl} · 令牌 ${data.masked || "已保存"}`
      : `未配置 · 使用 ${data.baseUrl || "https://git.tsinghua.edu.cn"}`;
  };
  const save = el("button", {
    class: "primary", type: "button", text: "保存",
    onclick: event => runAction(event.currentTarget, async () => {
      const data = await api("/api/gitlab/config", { method: "PUT", body: { baseUrl: baseInput.value.trim(), token: tokenInput.value } });
      tokenInput.value = "";
      describe(data);
      outcome.textContent = "已保存"; outcome.hidden = false;
      return data;
    }, { pending: "保存中…", errorNode }),
  });
  const test = el("button", {
    class: "ghost", type: "button", text: "测试连接",
    onclick: event => runAction(event.currentTarget, async () => {
      const data = await api("/api/gitlab/test", { method: "POST" });
      outcome.textContent = `已连接 · ${data.user?.name || data.user?.username || "账号"} · GitLab ${data.version}`;
      outcome.hidden = false;
      errorNode.hidden = true;
      return data;
    }, { pending: "连接中…", errorNode }),
  });
  void api("/api/gitlab/config").then(data => { if (status.isConnected) describe(data); }).catch(() => { if (status.isConnected) status.textContent = "配置读取失败，可重试"; });
  return el("div", { class: "stack gitlab-settings" }, [
    status,
    el("label", { class: "field" }, [el("span", { class: "field-label", text: "GitLab 地址" }), baseInput]),
    el("label", { class: "field" }, [el("span", { class: "field-label", text: "访问令牌" }), tokenInput]),
    el("div", { class: "settings-actions" }, [save, test]),
    outcome,
    errorNode,
  ]);
}

/* ---------------- 第三方模型提供商 ---------------- */
function providerRow(provider, reload) {
  const active = el("input", { type: "checkbox", class: "switch-input", "aria-label": "启用 " + provider.name, title: "启用后对话改走该提供商" });
  active.checked = state.providersActiveId === provider.id;
  active.addEventListener("change", () => runAction(active, async () => {
    try {
      // 取消勾选即停用，回到内置路由。
      await api("/api/providers/active", { method: "PUT", body: { id: active.checked ? provider.id : "" } });
      reload();
    } catch (e) {
      active.checked = !active.checked;
      toast(e.message || "切换失败。");
    }
  }));
  const detail = el("div", { class: "stack" }, [
    el("strong", { text: provider.name + (provider.kind === "anthropic" ? " · Anthropic" : provider.kind === "openai-responses" ? " · Responses" : " · OpenAI 兼容") }),
    el("span", { class: "small muted", text: provider.baseUrl }),
    el("span", { class: "small muted", text: (provider.model ? "默认模型 " + provider.model : "未选模型") + (provider.models?.length ? ` · 已导入 ${provider.models.length} 个` : "") + ` · 密钥 ${provider.masked || "已保存"}` }),
  ]);
  const test = el("button", { class: "ghost", type: "button", text: "测试" });
  test.addEventListener("click", () => runAction(test, async () => {
    const data = await api(`/api/providers/${provider.id}/test`, { method: "POST" });
    toast(`连接正常，上游有 ${data.count} 个模型。`);
    return data;
  }));
  const importModels = el("button", { class: "ghost", type: "button", text: "导入模型" });
  importModels.addEventListener("click", () => runAction(importModels, async () => {
    const data = await api(`/api/providers/${provider.id}/models`, { method: "POST" });
    toast(`已导入 ${data.models.length} 个模型，可在对话页选择。`);
    reload();
    return data;
  }));
  const remove = el("button", { class: "ghost danger", type: "button", text: "删除" });
  remove.addEventListener("click", () => runAction(remove, async () => {
    if (!confirm(`删除提供商“${provider.name}”？`)) return;
    await api(`/api/providers/${provider.id}`, { method: "DELETE" });
    reload();
  }));
  return el("div", { class: "card" }, [
    el("div", { class: "row between" }, [detail, el("div", { class: "row schedule-actions" }, [active, test, importModels, remove])]),
  ]);
}
function providerCard() {
  const list = el("div", { class: "stack" });
  const nameInput = el("input", { type: "text", placeholder: "名称，如 深度求索", "aria-label": "提供商名称", maxlength: "40" });
  const kindSelect = el("select", { "aria-label": "协议" }, [
    el("option", { value: "openai", text: "OpenAI 兼容（/chat/completions）" }),
    el("option", { value: "openai-responses", text: "OpenAI Responses（/v1/responses）" }),
    el("option", { value: "anthropic", text: "Anthropic（/v1/messages）" }),
  ]);
  const baseInput = el("input", { type: "url", placeholder: "https://api.openai.com/v1", "aria-label": "接口地址" });
  const keyInput = el("input", { type: "password", placeholder: "API 密钥", "aria-label": "API 密钥", autocomplete: "off", spellcheck: "false" });
  const modelInput = el("input", { type: "text", placeholder: "默认模型（导入后可留空）", "aria-label": "默认模型" });
  const errorNode = el("p", { class: "error inline-error", role: "alert", hidden: true });
  const submit = el("button", { class: "primary", type: "button", text: "添加提供商" });
  const reload = () => { state.providersLoaded = false; refreshProviders(); };
  submit.addEventListener("click", () => runAction(submit, async () => {
    errorNode.hidden = true;
    const body = { name: nameInput.value.trim(), kind: kindSelect.value, baseUrl: baseInput.value.trim(), apiKey: keyInput.value, model: modelInput.value.trim() };
    try {
      await api("/api/providers", { method: "POST", body });
      keyInput.value = "";
      reload();
    } catch (e) {
      errorNode.hidden = false;
      errorNode.textContent = e.message || "添加失败。";
    }
  }, { pending: "保存中…", errorNode }));
  const draw = () => {
    clear(list);
    if (!state.providers.length) {
      list.append(el("p", { class: "small muted", text: "还没有第三方提供商；不添加时继续使用内置 MadModel。" }));
      return;
    }
    for (const provider of state.providers) list.append(providerRow(provider, reload));
  };
  const refreshProviders = () => {
    void api("/api/providers").then(data => {
      state.providers = data.providers || [];
      state.providersActiveId = data.activeId || "";
      draw();
    }).catch(() => { state.providers = state.providers || []; });
  };
  draw();
  if (!state.providersLoaded) {
    state.providersLoaded = true;
    void api("/api/providers").then(data => {
      state.providers = data.providers || [];
      state.providersActiveId = data.activeId || "";
      // 只刷新这一块，避免整页重绘把用户正在操作的其它设置卡换掉。
      draw();
    }).catch(() => { state.providers = []; draw(); });
  }
  return el("div", { class: "stack provider-settings" }, [
    list,
    el("div", { class: "card stack" }, [
      el("h3", { text: "添加提供商" }),
      nameInput,
      el("div", { class: "form-row" }, [kindSelect, baseInput]),
      keyInput,
      modelInput,
      submit,
      errorNode,
      el("p", { class: "small muted", text: "密钥只保存在本机；启用后对话改走该提供商，停用即回到 MadModel。" }),
    ]),
  ]);
}
function settingsView() {
  const toolCalls = state.messages.filter(block => block.kind === "tool");
  const wrap = el("div", { class: "stack settings-page" });
  wrap.append(el("h2", { text: "设置" }));
  const meta = state.meta || {};
  const diagnostics = el("details", { class: "help-section" }, [
    el("summary", { text: "诊断信息" }),
    el("div", { class: "stack" }, [
      el("h3", { text: "运行信息" }),
      el("div", { class: "small", text: `版本 ${meta.version || "-"} · 主机 ${meta.hostname || "-"}` }),
      el("div", { class: "small", text: `模型路由 ${meta.model?.route || "-"} · 模型 ${meta.model?.name || "自动"}` }),
      el("div", { class: "small", text: `账号 ${meta.account?.masked || "未绑定"}` }),
    ]),
  ]);
  const surface = el("div", { class: "settings-surface" });
  const showTools = el("input", { type: "checkbox", checked: state.toolDetails });
  showTools.addEventListener("change", () => {
    state.toolDetails = showTools.checked;
    try { localStorage.setItem("thu-campus.toolDetails", state.toolDetails ? "on" : "off"); } catch { /* 本地偏好不可写时保持当前会话内生效 */ }
    render();
  });
  const toolLog = el("div", { class: "stack tool-log" });
  if (!toolCalls.length) toolLog.append(el("p", { class: "small muted", text: "本次会话还没有工具调用。" }));
  for (const call of toolCalls) {
    const item = el("details", { class: "tool-card", dataset: { state: call.state || "done" } }, [
      el("summary", {}, [el("span", { class: "tool-name", text: call.name || "工具" }), el("span", { class: "tool-state", text: call.state === "failed" ? "失败" : call.state === "running" ? "执行中" : "完成" })]),
      el("pre", { text: pretty(call.args) }),
      el("div", { class: "small muted", text: "结果" }),
      el("pre", { text: pretty(call.result ?? call.error ?? "（暂无结果）") }),
    ]);
    toolLog.append(item);
  }
  surface.append(workspaceStorageCard(), settingsSection("对话模型", [modelPicker("settings-model"), effortPicker("settings-effort"), compactToolsToggle()]));
  const debugToggle = el("input", { type: "checkbox" });
  const debugState = el("p", { class: "small muted", text: "读取中…" });
  const debugActions = el("div", { class: "settings-actions" });
  const debugSection = settingsSection("详细调试日志", [
    el("label", { class: "switch-row" }, [debugToggle, el("span", { text: "开启详细运行日志" })]),
    debugState,
    debugActions,
  ]);
  const paintDebug = data => {
    debugToggle.checked = data?.enabled === true;
    const size = data?.totalBytes ? (data.totalBytes / 1024).toFixed(1) + " KB" : "0 KB";
    debugState.textContent = data?.enabled ? `已开启 · 日志目录 ${data.dir || "-"} · 共 ${size}` : "默认关闭；开启后记录 HTTP、对话与工具运行细节，便于测试排查。";
  };
  const loadDebug = async () => {
    try { paintDebug(await api("/api/debug-log")); }
    catch { debugState.textContent = "当前实例未启用调试日志接口。"; }
  };
  debugToggle.addEventListener("change", async () => {
    try { paintDebug(await api("/api/debug-log", { method: "PUT", body: { enabled: debugToggle.checked } })); }
    catch (error) { debugState.textContent = "切换失败：" + (error?.message || "请稍后重试。"); }
  });
  debugActions.append(
    el("button", { class: "ghost", type: "button", text: "导出最近日志", onclick: event => void downloadDebugLog(event.currentTarget) }),
    el("button", { class: "ghost danger", type: "button", text: "清空日志", onclick: async () => {
      try { paintDebug(await api("/api/debug-log/clear", { method: "POST", body: {} })); }
      catch (error) { debugState.textContent = "清空失败：" + (error?.message || "请稍后重试。"); }
    } }),
  );
  void loadDebug();
  surface.append(debugSection);
  surface.append(settingsSection("工具调用记录", [
    el("label", { class: "switch-row" }, [showTools, el("span", { text: "在对话中显示完整工具调用卡片" })]),
    el("p", { class: "small muted", text: "默认隐藏，避免工具流程占用对话主界面；展开下方条目查看参数与结果。" }),
    toolLog,
  ]));
  const codeNode = el("output", { class: "pair-code", "aria-label": "一次性配对码", hidden: true });
  const validity = el("span", { class: "small muted", hidden: true });
  const errorNode = el("p", { class: "error inline-error", role: "alert", hidden: true });
  const linkBox = el("div", { class: "stack pair-links" });
  const inviteButton = el("button", {
    class: "primary", type: "button", text: "生成配对码",
    onclick: (event) => runAction(event.currentTarget, async () => {
      const data = await api("/api/pair/invite", { method: "POST" });
      codeNode.textContent = data.code; codeNode.hidden = false;
      validity.textContent = `${data.ttlSeconds}秒内有效 · 仅可使用一次`; validity.hidden = false;
      clear(linkBox);
      const urls = (data.lanUrls || []).length ? data.lanUrls : [location.origin];
      const inviteCode = sanitizePairCode(String(data.code ?? ""));
      for (const url of urls) {
        const safeUrl = sanitizeBaseUrl(url);
        if (!inviteCode || !safeUrl) continue;
        const web = `${trimTrailingSlashes(safeUrl)}/#code=${inviteCode}`;
        const app = `thucampus://pair?base=${encodeURIComponent(safeUrl)}&code=${inviteCode}`;
        linkBox.append(pairLinkRow("浏览器打开", web), pairLinkRow("App深链", app));
      }
      return data;
    }, { pending: "正在生成…", success: "配对码已生成", errorNode }),
  });
  surface.append(settingsSection("接入其它设备", [inviteButton, errorNode, codeNode, validity, linkBox]));
  diagnostics.append(residentCard(), el("a", { href: "/preview.html", target: "_blank", rel: "noreferrer", text: "设计目录" }));
  surface.append(settingsSection("模型提供商", [providerCard()], "settings-providers"));
  surface.append(settingsSection("GitLab", [gitlabCard()], "settings-gitlab"));
surface.append(settingsSection("帮助与诊断", [helpPanel(diagnostics)]));
  surface.append(settingsSection("设备安全", [rotateTokenButton(), el("button", {
    class: "ghost danger", type: "button", text: "清除本地令牌并退出",
    onclick: () => { forgetToken(); showPair("已清除本地令牌。"); },
  })], "settings-security"));
  wrap.append(surface);
  return wrap;
}

function compactToolsToggle() {
  const stateNode = el("p", { class: "small muted", role: "status", hidden: true });
  const box = el("input", { type: "checkbox", id: "settings-compact-tools" });
  box.checked = state.settings?.compactTools === true;
  box.addEventListener("change", () => void setCompactTools(box.checked, box, stateNode));
  box.className = "switch-input";
  return el("label", { class: "switch-row", for: "settings-compact-tools" }, [
    box,
    el("span", { class: "stack" }, [
      el("strong", { text: "精简工具模式" }),
      el("span", { class: "small muted", text: "模型只拿到“检索/调用”两个入口，写入仍在工具页用完整模式确认。" }),
      stateNode,
    ]),
  ]);
}
async function setCompactTools(enabled, box, statusNode) {
  statusNode.hidden = false;
  statusNode.textContent = "保存中…";
  try {
    const data = await api("/api/settings", { method: "PUT", body: { compactTools: enabled } });
    state.settings = { ...(state.settings || {}), compactTools: data.settings?.compactTools === true };
    statusNode.textContent = enabled ? "已开启：下一轮对话起生效。" : "已关闭：模型恢复完整工具清单。";
  } catch (e) {
    box.checked = !enabled;
    statusNode.textContent = e.message || "保存失败，保持原设置。";
  }
}
function rotateTokenButton() {
  const status = el("p", { class: "small muted", role: "status", hidden: true });
  const button = el("button", {
    class: "ghost", type: "button", text: "重新签发本机令牌",
    onclick: () => runAction(button, async () => {
      if (!confirm("重新签发后，其它已配对设备与本机旧令牌都会立即失效，需要用新令牌重新连接。继续？")) return;
      status.hidden = false;
      status.textContent = "正在签发新令牌…";
      try {
        const data = await api("/api/session/rotate", { method: "POST", body: {} });
        const token = sanitizeToken(String(data.token ?? ""));
        if (!token) throw new Error("服务返回的令牌不合法，未保存。");
        state.token = token;
        writeConnection(localStorage, { base: state.base || location.origin, token });
        status.textContent = "新令牌已保存，本机继续可用；旧令牌与其它设备已失效。";
        toast("本机令牌已重新签发。");
      } catch (e) {
        status.textContent = e.code === "ROTATION_FIXED_TOKEN"
          ? "当前使用固定令牌，需在运行配置里更换后重新配对。"
          : e.message || "令牌签发失败，旧令牌仍然有效。";
      }
    }),
  });
  return el("div", { class: "stack" }, [button, status]);
}
async function loadSessions() {
  try {
    const data = await api("/api/sessions");
    state.sessions = data.sessions || [];
    state.sessionsError = "";
  } catch {
    state.sessionsError = "会话刷新失败，请重试。";
  }
  refreshSidebar();
}
let sessionNavigation = 0;
function pendingQueueLength() {
  const queue = turnQueue.snapshot();
  return queue.pending.length;
}
function startNewConversation() {
  if (!leaveCurrentConversation()) return;
  sessionNavigation++;
  state.sessionId = null;
  state.messages = [];
  state.chatDraft = "";
  state.view = "chat";
  render();
  $("#composer")?.focus();
}
async function openSavedSession(id, button) {
  if (!leaveCurrentConversation()) return;
  const ticket = ++sessionNavigation;
  const displayedView = $("#view").firstElementChild;
  await runAction(button, async () => {
    const data = await api("/api/sessions/" + encodeURIComponent(id));
    if (ticket !== sessionNavigation || $("#view").firstElementChild !== displayedView) return;
    state.sessionId = data.session.id;
    state.messages = blocksFromSession(data.session);
    state.view = "chat";
    render();
  }, { pending: "正在打开…" });
}
function refreshSidebar() {
  const list = $("#recent-list");
  if (!list) return;
  const sessions = recentSessions(state.sessions);
  $("#rail-new-chat").disabled = hasQueuedWork();
  $("#rail-recents").hidden = !sessions.length && !state.sessionsError;
  $("#recent-error").hidden = !state.sessionsError;
  $("#recent-error").textContent = state.sessionsError;
  $("#recent-retry").hidden = !state.sessionsError;
  clear(list);
  for (const session of sessions) list.append(el("button", {
    class: "recent-session", type: "button", text: session.title, title: session.title,
    disabled: hasQueuedWork(), "aria-current": String(state.view === "chat" && state.sessionId === session.id),
    dataset: { sessionId: session.id },
    onclick: event => openSavedSession(session.id, event.currentTarget),
  }));
}
function initSidebar() {
  const storage = $("#rail-storage");
  storage.draw = () => {
    const info = currentStoragePresentation();
    storage.querySelector(".rail-storage-label").textContent = sidebarStorageLabel(info);
    storage.dataset.s = info.state;
  };
  storage.addEventListener("click", () => { state.view = "settings"; render(); });
  $("#rail-new-chat").addEventListener("click", startNewConversation);
  $("#recent-retry").addEventListener("click", loadSessions);
  storage.draw();
  refreshSidebar();
}

/* ---------------- 定时任务 ---------------- */
function scheduleWhenText(task) {
  if (task.kind === "once") return "单次 " + formatLocal(task.at);
  if (task.kind === "daily") return "每天 " + task.time;
  const days = (task.days || []).map(day => "一二三四五六日"[day - 1]).join("、");
  return "每周" + days + " " + task.time;
}
function formatLocal(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value || "");
  const pad = n => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
async function loadSchedules() {
  try {
    const data = await api("/api/schedules");
    state.schedules = data.tasks || [];
    state.schedulesError = "";
    state.schedulesRunner = data.runner || null;
  } catch (e) {
    state.schedules = state.schedules || [];
    state.schedulesError = e.message || "定时任务读取失败。";
  }
}
function scheduleForm(onDone) {
  const title = el("input", { type: "text", placeholder: "任务名称", "aria-label": "任务名称", maxlength: "60" });
  const prompt = el("textarea", { rows: "3", placeholder: "到点后在新会话里执行的指令", "aria-label": "任务指令" });
  const kind = el("select", { "aria-label": "频率" }, [
    el("option", { value: "once", text: "单次" }),
    el("option", { value: "daily", text: "每天" }),
    el("option", { value: "weekly", text: "每周" }),
  ]);
  const at = el("input", { type: "datetime-local", "aria-label": "执行时间" });
  const time = el("input", { type: "time", value: "08:30", "aria-label": "执行时刻" });
  const days = el("input", { type: "text", placeholder: "星期几，如 1,3,5（1=周一）", "aria-label": "星期几" });
  const error = el("p", { class: "error inline-error", role: "alert", hidden: true });
  const submit = el("button", { class: "primary", type: "button", text: "创建任务" });
  const sync = () => {
    const value = kind.value;
    at.hidden = value !== "once";
    time.hidden = value === "once";
    days.hidden = value !== "weekly";
  };
  kind.addEventListener("change", sync);
  sync();
  submit.addEventListener("click", () => runAction(submit, async () => {
    error.hidden = true;
    const body = { title: title.value.trim(), prompt: prompt.value.trim(), kind: kind.value };
    if (kind.value === "once") body.at = at.value;
    else body.time = time.value;
    if (kind.value === "weekly") body.days = days.value.split(/[,，\s]+/).map(Number).filter(day => Number.isInteger(day) && day >= 1 && day <= 7);
    try {
      await api("/api/schedules", { method: "POST", body });
      title.value = ""; prompt.value = ""; days.value = "";
      onDone?.();
    } catch (e) {
      error.hidden = false;
      error.textContent = e.message || "创建失败。";
    }
  }));
  return el("div", { class: "stack card" }, [
    el("h3", { text: "新建定时任务" }),
    title, prompt,
    el("div", { class: "form-row" }, [kind, time, at, days]),
    error, submit,
  ]);
}
function scheduleRow(task, reload) {
  const detail = el("div", { class: "stack" }, [
    el("strong", { text: task.title }),
    el("span", { class: "small muted", text: scheduleWhenText(task) }),
    el("span", { class: "small muted", text: task.nextRunAt ? "下次 " + formatLocal(task.nextRunAt) : "已停止，不会再执行" }),
    task.lastStatus
      ? el("span", { class: task.lastStatus === "failed" ? "small error" : "small muted", text: (task.lastStatus === "failed" ? "上次失败：" : "上次成功：") + formatLocal(task.lastRunAt) + (task.lastError ? "，" + task.lastError : "") })
      : el("span", { class: "small muted", text: "还没执行过" }),
  ]);
  const toggle = el("input", { type: "checkbox", class: "switch-input", "aria-label": task.title + " 启用" });
  toggle.checked = task.enabled !== false;
  toggle.addEventListener("change", () => runAction(toggle, async () => {
    try {
      await api("/api/schedules/" + task.id, { method: "PATCH", body: { enabled: toggle.checked } });
      reload?.();
    } catch (e) {
      toggle.checked = !toggle.checked;
      toast(e.message || "保存失败。");
    }
  }));
  const remove = el("button", { class: "ghost danger", type: "button", text: "删除" });
  remove.addEventListener("click", () => runAction(remove, async () => {
    if (!confirm("删除定时任务“" + task.title + "”？删除后不再执行。")) return;
    try {
      await api("/api/schedules/" + task.id, { method: "DELETE" });
      reload?.();
    } catch (e) {
      toast(e.message || "删除失败。");
    }
  }));
  return el("div", { class: "card" }, [
    el("div", { class: "row between" }, [detail, el("div", { class: "row schedule-actions" }, [toggle, remove])]),
  ]);
}
function schedulesView() {
  const wrap = el("div", { class: "stack schedules-page" });
  wrap.append(el("h2", { text: "定时任务" }));
  if (state.schedulesError) wrap.append(el("p", { class: "error inline-error", role: "alert", text: state.schedulesError }));
  const list = el("div", { class: "stack" });
  const reload = () => void loadSchedules().then(() => render());
  wrap.append(list, scheduleForm(reload));
  const draw = () => {
    clear(list);
    if (!state.schedules.length) {
      list.append(el("div", { class: "empty", text: "还没有定时任务。可以在这里创建，也可以直接让助手创建。" }));
      return;
    }
    for (const task of state.schedules) list.append(scheduleRow(task, reload));
  };
  draw();
  if (!state.schedulesLoaded) {
    state.schedulesLoaded = true;
    void loadSchedules().then(() => { if (state.view === "schedules") render(); });
  }
  return wrap;
}
function render() {
  jobPoller.stop();
  const view = $("#view");
  view.dataset.view = state.view;
  $("#view-context").textContent = ({chat:"对话工作台",timetable:"课表",sports:"体育",seat:"图书馆",sessions:"会话记录",services:"连接与服务",tools:"工具目录",settings:"偏好设置",schedules:"定时任务"})[state.view] || "对话工作台";
  clear(view);
  for (const tab of document.querySelectorAll(".tab"))
    tab.setAttribute("aria-current", tab.dataset.view === state.view ? "page" : "false");
  const views = {
    chat: chatView,
    timetable: () => timetablePage(),
    sports: () => sportsPage(),
    seat: () => seatPage(),
    sessions: sessionsView,
    services: servicesView,
    tools: toolsView,
    settings: settingsView,
    schedules: schedulesView,
  };
  view.append((views[state.view] || chatView)());
  chatWidthUI.refresh();
  syncModelPickers();
  jobPoller.sync();
  if (state.view === "chat") {
    const scroller = $("#messages");
    scroller.scrollTop = scroller.scrollHeight;
  }
}
async function start() {
  initSidebar();
  chatWidthUI.init();
  window.addEventListener("beforeunload", event => {
    if (!turnQueue.snapshot().pending.length) return;
    event.preventDefault();
    event.returnValue = "";
  });
  document.addEventListener("click", event => {
    for (const popover of document.querySelectorAll(".composer-popover[open]")) if (!popover.contains(event.target)) popover.open = false;
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    for (const popover of document.querySelectorAll(".composer-popover[open]")) { popover.open = false; popover.querySelector("summary").focus(); }
  });
  bootToken();
  if (!state.token) await redeemSessionCode();
  document.addEventListener("visibilitychange", () => jobPoller.sync());
  window.addEventListener("pagehide", () => jobPoller.stop());
  for (const tab of document.querySelectorAll(".tab"))
    tab.addEventListener("click", () => {
      state.view = tab.dataset.view;
      render();
      // 只在切到会话页时取一次数据；不能让 render 自己触发加载，否则会自激。
      if (state.view === "sessions") {
        $("#view .sessions-view").setAttribute("aria-busy", "true");
        void loadSessions().then(() => {
          if (state.view !== "sessions") return;
          const panel = $("#view .sessions-view");
          panel?.updateSessions();
          panel?.setAttribute("aria-busy", "false");
        });
      }
    });
  const resolveAutoTheme = () => {
  const hour = new Date().getHours();
  return hour >= 6 && hour < 18 ? "light" : "dark";
};
let themeMode = "auto";
const syncThemeButtons = () => {
  for (const [id, mode] of [["theme-light", "light"], ["theme-dark", "dark"], ["theme-auto", "auto"]]) {
    const node = document.getElementById(id);
    if (node) node.setAttribute("aria-pressed", String(themeMode === mode));
  }
};
const applyTheme = mode => {
  themeMode = mode === "light" || mode === "dark" ? mode : "auto";
  document.documentElement.dataset.theme = themeMode === "auto" ? resolveAutoTheme() : themeMode;
  try {
    localStorage.setItem("campus.theme", themeMode);
  } catch {}
  syncThemeButtons();
};
document.getElementById("theme-light")?.addEventListener("click", () => applyTheme("light"));
document.getElementById("theme-dark")?.addEventListener("click", () => applyTheme("dark"));
document.getElementById("theme-auto")?.addEventListener("click", () => applyTheme("auto"));
applyTheme((() => {
  try {
    return localStorage.getItem("campus.theme") || "auto";
  } catch {
    // 存储被禁用时沿用 theme.js 已解析出的配色，避免开机抖动。
    return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  }
})());
const autoThemeTimer = setInterval(() => {
  if (themeMode === "auto") document.documentElement.dataset.theme = resolveAutoTheme();
}, 60000);
autoThemeTimer?.unref?.();
let authFreshAt = 0;
/** 回到页面/窗口获得焦点时核验一次登录态，避免界面显示的是几分钟前的结论。 */
function refreshAuthIfStale(maxAgeMs = 15000) {
  if (Date.now() - authFreshAt < maxAgeMs) return;
  authFreshAt = Date.now();
  void verifyAuthentication();
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && themeMode === "auto") document.documentElement.dataset.theme = resolveAutoTheme();
  if (!document.hidden) refreshAuthIfStale();
});
window.addEventListener("focus", () => refreshAuthIfStale());
  $("#pair-submit").addEventListener("click", submitPair);
  $("#unified-form").addEventListener("submit", event => { event.preventDefault(); void submitUnified(); });
  $("#pair-code").addEventListener("keydown", (event) => {
    if (event.key === "Enter") void submitPair();
  });
  $("#refresh").addEventListener("click", (event) => runAction(event.currentTarget, async () => {
    const ok = await refreshMeta();
    if (!ok) throw new Error(state.authError || "状态刷新失败，请重试。");
    render();
  }, { pending: "", success: "状态已更新" }));
  $("#auth-form").addEventListener("submit", submitAuth);
  $("#auth-switch").addEventListener("click", () => showAuth(state.authMode === "register" ? "login" : "register"));
  if (!state.token) {
    // 一次公开配置请求同时带回“是否已登录”，避免未登录时再打一个必然 401 的 /me。
    const config = await readPublicConfig();
    state.emailAuth = Boolean(config.emailAuth);
    state.pairingEnabled = config.pairingEnabled !== false;
    if (config.authenticated) {
      state.cookieAuth = true;
      state.userEmail = config.user?.email || "";
    } else if (state.emailAuth) {
      showAuth("login");
      return;
    } else {
      const autoPair = !!state.deeplinkCode;
      showPair(state.pairNotice || "");
      state.pairNotice = "";
      if (autoPair) setTimeout(() => void submitPair(), 120);
      return;
    }
  }
  const ok = await refreshMeta();
  if (!ok) return;
  rightSidebar.init();
  $("#app").hidden = false;
  $("#pair").hidden = true;
  await loadSessions();
  render();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
}
start().catch((e) => {
  showPair("启动失败：" + (e?.message || "未知错误"));
});
