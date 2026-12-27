import { runEvents } from "@/server/b1/chat-runs";
import { shopEndpoint } from "@/server/shops/http";
import { chatContext } from "@/server/b1/group-scope";
export function getEvents(request:Request,runId:string,shopId?:string) {
  return shopEndpoint(async()=>{
    const {owner,shop}=chatContext(request,shopId);
    const cursor=new URL(request.url).searchParams.get("after")??request.headers.get("Last-Event-ID")??"0";
    return runEvents(owner,shop.merchant.id,runId,/^\d+$/.test(cursor)?Number(cursor):-1,request.signal);
  });
}
