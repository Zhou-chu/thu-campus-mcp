/**
 * 座位登录/受信任设备相关路由。
 *
 * 单独成文件的原因：campus.mjs 有自己的规模上限，登录与“注册受信任设备”两者
 * 逻辑相关但都不属于“查询/预约”这类业务路由。
 */
export function createSeatAuthRoutes({ seatLogin, seatTrust, SeatError, readBody, json, sendLogin, settleLogin, loginFailure }) {
  return async function handleSeatAuth(pathname, method, req, res) {
    if (pathname === "/api/seat/login" && method === "POST") {
      try {
        // 学校要求二次认证时，界面可以带一次性验证码重试；成功后自动把本机注册为受信任设备。
        const body = await readBody(req, 4096).catch(() => ({}));
        const code = typeof body?.code === "string" ? body.code.trim() : "";
        const method2 = body?.method === "sms" ? "sms" : "totp";
        const options = code ? { code, method: method2, deviceName: "清华校园助手" } : null;
        const force = body?.force === true;
        return sendLogin(res, json, settleLogin("seat", await seatLogin(options, { force })));
      } catch (error) {
        if (error?.code === "BROWSER_BUSY")
          return sendLogin(res, json, loginFailure("seat", { code: "BROWSER_BUSY", message: error.message || "浏览器正被其它任务占用，请关闭占用窗口后重试。" }));
        if (!(error instanceof SeatError)) throw error;
        return sendLogin(res, json, loginFailure("seat", error));
      }
    }
    if (pathname === "/api/seat/trust" && method === "POST") {
      try {
        const body = await readBody(req, 4096).catch(() => ({}));
        const deviceName = typeof body?.deviceName === "string" && body.deviceName.trim() ? body.deviceName.trim().slice(0, 40) : "清华校园助手";
        return json(res, 200, { ok: true, ...(await seatTrust({ deviceName })) });
      } catch (error) {
        if (!(error instanceof SeatError)) throw error;
        return json(res, 200, { ok: false, error: { code: error.code, message: error.message } });
      }
    }
    return false;
  };
}