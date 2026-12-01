import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { createSeatAuthRoutes } from "../lib/app/routes/seat-auth.mjs";

const readBody = async req => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
};

const harness = ({ seatLogin, seatTrust }) => {
  const calls = [];
  const routes = createSeatAuthRoutes({
    seatLogin: async options => { calls.push(["login", options]); return seatLogin(options); },
    seatTrust: async options => { calls.push(["trust", options]); return seatTrust(options); },
    SeatError: class SeatError extends Error { constructor(code, message) { super(message); this.code = code; } },
    readBody,
    json: (res, status, body) => { res.statusCode = status; res.end(JSON.stringify(body)); },
    sendLogin: (res, json, body) => { res.statusCode = 200; res.end(JSON.stringify(body)); },
    settleLogin: (_service, result) => result,
    loginFailure: (_service, error) => ({ ok: false, error: { code: error.code, message: error.message } }),
  });
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    const handled = await routes(req.url, req.method, { ...req, body }, res);
    if (!handled) { res.statusCode = 404; res.end("{}"); }
  });
  return { routes, calls, server };
};

test("座位登录带验证码时透传给登录函数，成功注册受信任设备", async () => {
  const { routes } = harness({
    seatLogin: async options => ({ ok: true, via: "http", usedCode: Boolean(options?.code) }),
    seatTrust: async () => ({ ok: true }),
  });
  let payload = "";
  const res = { statusCode: 0, end: chunk => { payload = chunk; } };
  const req = { on: () => {}, [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify({ code: "123456", method: "sms" })); } };
  await routes("/api/seat/login", "POST", req, res);
  assert.equal(JSON.parse(payload).usedCode, true, "验证码应传给登录函数");
});

test("注册受信任设备：成功返回 ok，设备名默认清华校园助手", async () => {
  const { routes, calls } = harness({ seatLogin: async () => ({ ok: true }), seatTrust: async options => options });
  let payload = "";
  const res = { statusCode: 0, end: chunk => { payload = chunk; } };
  const req = { [Symbol.asyncIterator]: async function* () { yield Buffer.from("{}"); } };
  await routes("/api/seat/trust", "POST", req, res);
  assert.equal(JSON.parse(payload).ok, true);
  assert.equal(calls.at(-1)[1].deviceName, "清华校园助手");
});

test("不匹配的路径返回 false，由调用方继续处理", async () => {
  const { routes } = harness({ seatLogin: async () => ({ ok: true }), seatTrust: async () => ({ ok: true }) });
  assert.equal(await routes("/api/seat/seats", "GET", {}, {}), false);
});
