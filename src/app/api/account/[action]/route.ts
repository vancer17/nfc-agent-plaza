/** 本地工作台身份入口。仅允许本站登录、邀请式建号及本人或管理员操作。 */
import { clearSetupCookie, setupReady } from "@/server/account/bootstrap";
import { NextResponse } from "next/server";
import { z } from "zod";
import { changePassword, initialize, signIn } from "@/server/account/credentials";
import { localAccounts, localConfig, withAccounts } from "@/server/account/database";
import { dashboard, deleteMember, revokeTerminal, saveMember } from "@/server/account/management";
import { identityFor, profileFor, readToken, type Login } from "@/server/account/session";
import { boundedBody, RequestError } from "@/server/request";

export const runtime = "nodejs";

/** 统一动态路由参数。 */
interface Context { params: Promise<{ action: string }> }

/** 只将随机会话值交给浏览器的 HttpOnly Cookie 保存。 */
function authorize(result: Login): NextResponse {
  const { cookie, secure } = localConfig();
  const response = NextResponse.json({ account: profileFor(result.account), recoveryCode: result.recoveryCode });
  response.cookies.set(cookie, result.raw, {
    path: "/", httpOnly: true, secure, sameSite: "strict", maxAge: result.maxAge,
  });
  return response;
}

/** 身份轮询只查询有效性，不延长空闲登录。 */
function status(token: string, request: Request): NextResponse {
  return withAccounts(/** 凭据过期或已注销时显示登录页。 */ (db): NextResponse => {
    const initialized = !!db.prepare("SELECT 1 FROM account_organizations WHERE origin=?").get(localConfig().origin);
    if (initialized && token) {
      try {
        return NextResponse.json({ initialized, account: profileFor(identityFor(db, token)) });
      } catch (error) {
        if (!(error instanceof RequestError && error.status === 401)) throw error;
      }
    }
    return NextResponse.json({ initialized, account: null, setupReady: !initialized && setupReady(db, request) });
  });
}

/** 先校验来源、长度和方法，再验证身份。密码和一次性凭据仅经请求体传递。 */
async function handle(request: Request, action: string): Promise<NextResponse> {
  if (!localAccounts()) throw new RequestError(404, "演示模式没有本地账户。");
  const token = readToken(request);
  if (request.method === "GET") {
    if (action === "status") return status(token, request);
    if (action === "dashboard") return NextResponse.json(dashboard(token));
    throw new RequestError(404, "没有该操作。");
  }
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json")
    throw new RequestError(415, "请使用工作台表单提交。");
  const input: unknown = JSON.parse((await boundedBody(request, 64 * 1024)).toString("utf8"));
  const agent = request.headers.get("user-agent") ?? "";
  switch (action) {
    case "setup":
    case "recover": {
      const response = authorize(await initialize(action, input, token, agent, request));
      if (action === "setup") clearSetupCookie(response);
      return response;
    }
    case "login": return authorize(await signIn(input, token, agent));
    case "logout":
      z.object({}).strict().parse(input);
      revokeTerminal(token, input, true);
      break;
    case "password": await changePassword(token, input); break;
    case "save": await saveMember(token, input); break;
    case "delete": await deleteMember(token, input); break;
    case "revoke": revokeTerminal(token, input, false); break;
    default: throw new RequestError(404, "没有该操作。");
  }
  const response = NextResponse.json({ ok: true });
  if (action === "logout" || action === "password") {
    const { cookie, secure } = localConfig();
    response.cookies.set(cookie, "", { maxAge: 0, path: "/", secure, httpOnly: true, sameSite: "strict" });
  }
  return response;
}

/** 账号接口统一禁用缓存，错误响应不会携带凭据、堆栈或数据库路径。 */
async function route(request: Request, { params }: Context): Promise<Response> {
  let response: NextResponse;
  try {
    response = await handle(request, (await params).action);
  } catch (error) {
    const invalid = error instanceof z.ZodError || error instanceof SyntaxError;
    if (!invalid && !(error instanceof RequestError))
      console.error("[本地账户] 无法处理账号请求", error instanceof Error ? error.name : "unknown");
    const known = error instanceof RequestError ? error : new RequestError(invalid ? 400 : 503,
      invalid ? "请检查用户名、密码、凭据或授权信息。" : "账户服务暂不可用，请检查工作台安装配置。");
    response = NextResponse.json({ error: known.message }, { status: known.status });
  }
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Vary", "Cookie");
  response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
}

export { route as GET, route as POST };
