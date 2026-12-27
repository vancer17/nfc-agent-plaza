import { acceptChatRun,findRun } from "@/server/b1/chat-runs";
import { readChatBody } from "@/server/b1/chat-body";
import { sameShopOrigin,shopEndpoint } from "@/server/shops/http";
import { chatContext } from "@/server/b1/group-scope";

export function postRuns(request:Request,shopId?:string) {
  return shopEndpoint(async()=>{
    sameShopOrigin(request);
    const {owner,shop}=chatContext(request,shopId);
    const {body,file}=await readChatBody(request);
    const run=await acceptChatRun(body,owner,shop,request.headers.get("X-B1-Request-Id"),file);
    return Response.json(run,{status:202,headers:{"Cache-Control":"no-store"}});
  });
}
export function getRuns(request:Request,shopId?:string) {
  return shopEndpoint(async()=>{
    const {owner,shop}=chatContext(request,shopId);
    const q=new URL(request.url).searchParams;
    const run=q.has("requestId")?findRun(owner,shop.merchant.id,"request_id",q.get("requestId")):
      findRun(owner,shop.merchant.id,"session",q.get("sessionId"));
    return Response.json({run},{headers:{"Cache-Control":"no-store"}});
  });
}
