/** 共用工作台认证接口。正式账号与顾客匿名 Cookie 各自独立。 */
import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { getSessionInfo, SESSION_COOKIE } from "@/server/merchant-context";
import { listDevices, login, logout, register, replacePassword, revokeDevices } from "@/server/auth/accounts";
import { boundedBody, RequestError, sameOrigin } from "@/server/request";
import { revokeMonitorPlayback } from "@/server/monitor/playback";
import { shopEndpoint } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ action: string }> };

export function GET(request: Request, { params }: Context) {
  return shopEndpoint(async () => {
    sameOrigin(request);
    const { action } = await params;
    if (action === "session") return Response.json(getSessionInfo(request.headers));
    if (action === "devices") return Response.json(listDevices(request.headers));
    throw new RequestError(404, "找不到该操作。");
  });
}

function setSession(response: NextResponse, request: Request, token: string, expiresAt: number) {
  const secure = new URL(request.url).protocol === "https:" ||
    request.headers.get("x-forwarded-proto")?.split(",")[0].trim() === "https";
  response.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)),
  });
  response.cookies.set("plaza_monitor", "", { maxAge: 0, httpOnly: true, path: "/api/merchant" });
}

export function POST(request: Request, { params }: Context) {
  return shopEndpoint(async () => {
    sameOrigin(request);
    const { action } = await params;
    const headers = request.headers;
    if (!/^application\/json(?:;|$)/i.test(headers.get("content-type") || "") ||
        headers.get("sec-fetch-site") === "same-site") throw new RequestError(403, "请在当前工作台完成操作。");
    const raw = await boundedBody(request, 4096);
    let data: unknown;
    try { data = JSON.parse(raw.toString("utf8")); }
    catch { throw new RequestError(400, "请求内容格式有误。"); }
    let response: NextResponse, revoked: string[];
    try {
      if (action === "logout" || action === "revoke") {
        revoked = action === "logout" ? logout(headers) : revokeDevices(headers, data);
        response = NextResponse.json({ ok: true });
        if (action === "logout") setSession(response, request, "", 0);
      } else {
        const result = action === "register" ? await register(headers, data)
          : action === "login" ? await login(headers, data)
          : action === "password" || action === "recover" ? await replacePassword(headers, data, action === "recover")
          : null;
        if (!result) throw new RequestError(404, "找不到该操作。");
        response = NextResponse.json(result.body, { status: action === "register" ? 201 : 200 });
        setSession(response, request, result.token, result.expiresAt);
        revoked = result.revoked;
      }
    } catch (error) {
      if (error instanceof ZodError) throw new RequestError(422, "请检查输入内容，账号需 3–32 个字符，密码需 10–128 个字符。");
      throw error;
    }
    // 凭据已在事务内失效，网关临时不可用时由播放清理任务重试。
    await Promise.allSettled(revoked.map(id => revokeMonitorPlayback(id)));
    return response;
  });
}
