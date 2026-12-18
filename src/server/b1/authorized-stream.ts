/** 长连接跨越会话失效时刻时，已建立的订阅也须停止下发经营资料。 */
import { localAccounts } from "@/server/account/session";
import { shopIdentity } from "@/server/shops/http";

/** 仅包装已鉴权的诊断事件流；终止转换会同时通知上游停止本次订阅。 */
export function authorizedDiagnosisStream(request: Request, shop: string, response: Response): Response {
  if (!localAccounts() || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    return response;
  }
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    /** 每次推送前按原凭据和门店重新校验；撤权后终止订阅，不回传异常详情。 */
    transform(chunk, controller): void {
      try {
        shopIdentity(request, "diagnosis.view", shop);
      } catch {
        controller.terminate();
        return;
      }
      controller.enqueue(chunk);
    },
  }));
  return new Response(stream, { status: response.status, headers: response.headers });
}
