/** B1 诊断事件订阅。持续检查设备会话，断开时保留原运行。 */
import { runEvents } from "@/server/b1/chat-runs";
import { shopEndpoint, shopIdentity } from "@/server/shops/http";
import { chatContext } from "@/server/b1/group-scope";

/** 登录过期或远程退出后停止向该设备推送。后台诊断任务不依赖浏览器会话。 */
export function guardChatEvents(request: Request, response: Response): Response {
  if (!response.body) return response;
  let nextCheck = 0;
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    /** 每秒核验当前设备是否仍可读取会话，失效时丢弃后续数据。 */
    transform(chunk: Uint8Array, controller: TransformStreamDefaultController<Uint8Array>): void {
      if (Date.now() >= nextCheck) {
        try { shopIdentity(request); }
        catch { controller.terminate(); return; }
        nextCheck = Date.now() + 1000;
      }
      controller.enqueue(chunk);
    },
  }));
  return new Response(stream, { status: response.status, headers: response.headers });
}

/** 以查询游标或浏览器最后收到的事件编号恢复订阅。 */
export function getEvents(request: Request, runId: string, shopId?: string): Promise<Response> {
  return shopEndpoint(
    /** 只从服务端核验的授权范围恢复当前轮次。 */
    (): Response => {
      const { owner, scope } = chatContext(request, shopId);
      const cursor = new URL(request.url).searchParams.get("after") ?? request.headers.get("Last-Event-ID") ?? "0";
      const response = runEvents(owner, scope, runId, /^\d+$/.test(cursor) ? Number(cursor) : -1, request.signal);
      return guardChatEvents(request, response);
    },
  );
}
