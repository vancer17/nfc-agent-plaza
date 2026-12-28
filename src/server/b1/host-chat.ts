/** B1 旧资料服务的文件传输。仅供已有报告与工作区资产使用，资料迁移完成后随原生文件入口一并移除。 */
import { getServerRuntimeConfig } from "@/config/runtime";
import { ShopError } from "@/server/shops/http";

/** 按已授权的服务端路径下载文件或上传表单，复用调用方传入的取消和超时信号。 */
export async function hostRequest(path: string, body: FormData | undefined, signal: AbortSignal): Promise<Response> {
  const { hostUrl, token } = getServerRuntimeConfig().b1;
  if (!token) throw new ShopError(503, "分析资料服务尚未配置，请联系管理员。");
  let response: Response;
  try {
    response = await fetch(hostUrl + "/api" + path, {
      method: body === undefined ? "GET" : "POST", body, signal, redirect: "error", cache: "no-store",
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    signal.throwIfAborted();
    throw new ShopError(503, "分析资料服务暂时无法连接，请稍后重试。");
  }
  if (response.ok) return response;
  if (response.status === 404 && body === undefined) throw new ShopError(404, "未找到该分析资料。");
  if (response.status === 404 || response.status === 409) throw new ShopError(409, "分析资料所属会话已不可用。");
  if (response.status === 401 || response.status === 403) throw new ShopError(503, "分析资料服务凭据不可用，请联系管理员。");
  throw new ShopError(502, "分析资料服务未接受本次请求，请稍后再试。");
}
