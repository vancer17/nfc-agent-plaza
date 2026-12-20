/** 工作台到独立互联节点的本机 IPC。只使用部署指定的 Unix 套接字，不接受浏览器提供的地址。 */
import "server-only";
import { createConnection } from "node:net";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { can, type AccountIdentity } from "@/domain/account";
import {
  acknowledgement, directory, invitation, NOTICE, observation, readiness, reason, serviceStatus,
  type Command, type ServiceStatus,
} from "@/domain/federation";
import { digest } from "@/server/account/database";
import { RequestError } from "@/server/request";

/** 每个请求独占连接，单条结果受绝对超时与响应字节数上限约束。 */
async function roundTrip(data: object, timeout: number, signal?: AbortSignal): Promise<unknown> {
  const path = process.env.MERCHANT_FEDERATION_SOCKET;
  if (!path || !isAbsolute(path) || path.includes("\0") || Buffer.byteLength(path) > 107)
    throw new RequestError(503, reason("unconfigured"));
  const limit = AbortSignal.timeout(timeout);
  const socket = createConnection({ path, signal: signal ? AbortSignal.any([signal, limit]) : limit });
  try {
    socket.write(JSON.stringify(data) + "\n");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of socket) {
      if (!Buffer.isBuffer(chunk) || (size += chunk.length) > 384 * 1024) break;
      chunks.push(chunk);
      const newline = chunk.indexOf(10);
      if (newline === -1) continue;
      if (newline !== chunk.length - 1) break;
      return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
    }
  } catch {
    // Node 的网络异常含本机地址，不能原样进入浏览器或工作台日志。
    if (limit.aborted) throw new RequestError(504, reason("timeout"));
  } finally {
    socket.destroy();
  }
  throw new RequestError(503, reason("unavailable"));
}

/** 互联节点只接收已核准的命令，密码和未经检查的浏览器身份不出账户域。 */
export async function callNode(account: AccountIdentity, command: Command, signal?: AbortSignal): Promise<unknown> {
  if (!can(account, "system.federation.manage")) throw new RequestError(403, reason("forbidden"));
  if (command.op === "enable" && command.digest !== digest(NOTICE.join("\n")))
    throw new RequestError(409, "风险告知已更新，请重新加载页面后确认。");
  const data = {
    ...command, actor: account.userId, owner: account.owner, currentPassword: undefined, accepted: undefined,
  };
  const timeout = command.op === "status" ? 800 : ["list", "readiness"].includes(command.op) ? 1600 : command.op === "summary" ? 4000 : 12000;
  const response = await roundTrip(data, timeout, signal);
  const failure = z.object({ error: z.string() }).safeParse(response);
  if (failure.success) {
    const { error } = failure.data;
    const status = error === "disabled" ? 404 : ["unconfigured", "unavailable", "offline", "timeout"].includes(error) ? 503
      : ["denied", "forbidden"].includes(error) ? 403 : error === "stale" || error === "conflict" ? 409 : 400;
    throw new RequestError(status, reason(error));
  }
  const schema = ["status", "enable", "disable"].includes(command.op) ? serviceStatus
    : command.op === "readiness" ? readiness : command.op === "invite" ? invitation : command.op === "list" ? directory
      : command.op === "summary" ? observation : acknowledgement;
  const parsed = schema.safeParse(response);
  if (!parsed.success) throw new RequestError(502, reason("unavailable"));
  return parsed.data;
}

/** 服务状态不可核实时隐藏互联入口，保持其余工作台可用。 */
export async function nodeStatus(account: AccountIdentity): Promise<ServiceStatus | null> {
  if (!can(account, "system.federation.manage")) return null;
  try {
    return serviceStatus.parse(await callNode(account, { op: "status" }));
  } catch {
    return null;
  }
}
