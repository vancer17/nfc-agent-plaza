import { stopChatRun } from "@/server/b1/chat-runs";
import { sameShopOrigin,shopEndpoint,shopIdentity } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export function DELETE(request:Request,ctx:{params:Promise<{id:string;runId:string}>}) {
  return shopEndpoint(async()=>{
    sameShopOrigin(request);
    const {id,runId}=await ctx.params;
    const { owner } = shopIdentity(request, "diagnosis.view", id);
    const shop=requireOwnedShop(owner,id);
    return Response.json(stopChatRun(owner,shop.merchant.id,runId),{headers:{"Cache-Control":"no-store"}});
  });
}
