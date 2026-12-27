import { runEvents } from "@/server/b1/chat-runs";
import { shopEndpoint, shopIdentity } from "@/server/shops/http";
import { chatContext } from "@/server/b1/group-scope";

/** 登录过期或远程退出后停止向该设备推送。后台诊断任务不依赖浏览器会话。 */
export function guardChatEvents(request: Request, response: Response): Response {
  if (!response.body) return response;
  let nextCheck = 0;
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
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

export function getEvents(request:Request,runId:string,shopId?:string) {
  return shopEndpoint(async()=>{
    const {owner,shop}=chatContext(request,shopId);
    const cursor=new URL(request.url).searchParams.get("after")??request.headers.get("Last-Event-ID")??"0";
    const response = runEvents(owner,shop.merchant.id,runId,/^\d+$/.test(cursor)?Number(cursor):-1,request.signal);
    return guardChatEvents(request, response);
  });
}
