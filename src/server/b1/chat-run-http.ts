import { stopChatRun } from "@/server/b1/chat-runs";
import { sameShopOrigin,shopEndpoint } from "@/server/shops/http";
import { chatContext } from "@/server/b1/group-scope";
export function deleteRun(request:Request,runId:string,shopId?:string) {
  return shopEndpoint(async()=>{
    sameShopOrigin(request);
    const {owner,shop}=chatContext(request,shopId);
    return Response.json(stopChatRun(owner,shop.merchant.id,runId),{headers:{"Cache-Control":"no-store"}});
  });
}
