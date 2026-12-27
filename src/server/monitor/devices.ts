/** 通过当前站点私有目录的 Unix 套接字调用设备管理器。套接字路径、门店及会话不能由请求体指定。 */
import "server-only";
import { request } from "node:http";
import { dirname, join } from "node:path";
import type { MonitorDeviceRequest } from "@/domain/monitor-devices";
import { digest } from "@/server/merchant-context";
import { ShopError } from "@/server/shops/http";

/** 限定单次请求、响应大小与总时长。超时后由下一次读回权威版本，禁止客户端自动重放写入。 */
export async function deviceCommand(
  file: string, shopId: string, sessionId: string, command: MonitorDeviceRequest | { action: "list" }, signal: AbortSignal,
): Promise<unknown> {
  const body = JSON.stringify({ shopId, session: digest(sessionId), command });
  const timeout = AbortSignal.timeout(command.action === "add" ? 110000 : command.action === "connect" ? 35000 : 18000);
  try {
    return await new Promise<unknown>(/** 每个请求拥有独立连接，不保留任何设备登录资料。 */ (resolve, reject) => {
      const req = request({
        socketPath: join(dirname(file), "devices.sock"), method: "POST", path: "/command",
        signal: AbortSignal.any([signal, timeout]), agent: false,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      }, /** 协议只允许管理器返回公开字段和已脱敏的失败提示。 */ response => {
        const chunks: Buffer[] = [];
        let length = 0;
        response.on("error", reject);
        response.on("data", /** 防止异常管理器返回无界数据。 */ (chunk: Buffer): void => {
          length += chunk.length;
          if (length > 1024 * 1024) response.destroy(new Error("响应过大"));
          else chunks.push(chunk);
        });
        response.on("end", /** 只传递明确的业务错误。 */ (): void => {
          try {
            const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const status = response.statusCode ?? 503;
            if (status === 200) resolve(value);
            else if ([403, 404, 409, 422, 429, 503].includes(status) && value && typeof value === "object" &&
                     "error" in value && typeof value.error === "string") reject(new ShopError(status, value.error));
            else reject(new Error("无效的设备响应"));
          } catch (failure) { reject(failure); }
        });
      });
      req.on("error", reject);
      req.end(body);
    });
  } catch (failure) {
    if (failure instanceof ShopError) throw failure;
    throw new ShopError(503, timeout.aborted ? "设备响应超时，请刷新清单确认状态。" : "设备接入服务暂不可用，请检查边缘主机。");
  }
}
