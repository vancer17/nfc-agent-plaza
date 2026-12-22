/** 互联工作台同源入口。会话与主体仅从真实本地账号读取，轮询和摘要查询不延长登录。 */
import { NextResponse } from "next/server";
import { can, type AccountIdentity } from "@/domain/account";
import { command, isEnabled, readiness, reason } from "@/domain/federation";
import { confirmPassword } from "@/server/account/credentials";
import { localAccounts, withAccounts } from "@/server/account/database";
import { identityFor, readToken, recordAction } from "@/server/account/session";
import { callNode, nodeStatus } from "@/server/federation/node";
import { hasMonitorChannels } from "@/server/monitor/authorized-channels";
import { listOwnedShops } from "@/server/shops/store";
import { boundedBody, RequestError } from "@/server/request";

export const runtime = "nodejs";

/** 在异步操作前后核对同一管理员会话，不向演示账号开放。 */
function administrator(token: string): AccountIdentity {
  const actor = withAccounts(/** 只读身份校验，无空闲续期。 */ (db): AccountIdentity => identityFor(db, token));
  if (!can(actor, "system.federation.manage")) throw new RequestError(403, reason("forbidden"));
  return actor;
}

/** 逐次校验高风险操作，节点同时持久检查业务启用状态与授权代次。 */
async function handle(request: Request): Promise<Response> {
  if (!localAccounts()) throw new RequestError(404, "本机未启用正式账户。");
  const token = readToken(request);
  administrator(token);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json" || new URL(request.url).search)
    throw new RequestError(400, reason("invalid"));
  const input = command.safeParse(JSON.parse((await boundedBody(request, 8192)).toString("utf8")));
  if (!input.success) throw new RequestError(400, reason("invalid"));
  const action = input.data;
  if (!["status", "enable", "disable"].includes(action.op)) {
    const status = await nodeStatus(administrator(token));
    if (!status) throw new RequestError(503, reason("unavailable"));
    if (!isEnabled(status)) throw new RequestError(404, reason("disabled"));
  }
  if ("currentPassword" in action) await confirmPassword(token, action.currentPassword, true);
  const actor = administrator(token);
  const data = await callNode(actor, action, request.signal);
  const current = administrator(token);
  const { expiresAt } = current;
  if (action.op === "readiness" && !readiness.parse(data).available &&
      listOwnedShops(current.owner, [action.shopId]).length && hasMonitorChannels(current, action.shopId)) {
    // 监控路径由前端以原门店 ID 生成，不透传设备、来源或节点提供的链接。
    return NextResponse.json({ data: { available: false, monitor: true }, serverTime: Date.now(), expiresAt });
  }
  if (action.op === "enable" || action.op === "disable")
    recordAction(actor, action.op === "enable" ? "启用门店互联" : "关闭门店互联", "本机服务");
  return NextResponse.json({ data, serverTime: Date.now(), expiresAt });
}

/** 对外屏蔽节点响应原文和调用栈。成功及失败都禁止缓存与跨源读取。 */
export async function POST(request: Request): Promise<Response> {
  let response: Response;
  try {
    response = await handle(request);
  } catch (error) {
    const known = error instanceof RequestError ? error : error instanceof SyntaxError
      ? new RequestError(400, reason("invalid")) : new RequestError(503, reason("unavailable"));
    if (!(error instanceof RequestError || error instanceof SyntaxError))
      console.error("[门店互联] 无法完成本机请求", error instanceof Error ? error.name : "unknown");
    response = NextResponse.json({ error: known.message }, { status: known.status });
  }
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Vary", "Cookie");
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Cross-Origin-Resource-Policy", "same-origin");
  return response;
}
