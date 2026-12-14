import { runEvents } from "@/server/b1/chat-runs";
import { shopEndpoint,shopIdentity } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export function GET(request:Request,ctx:{params:Promise<{id:string;runId:string}>}) {
  return shopEndpoint(async()=>{
    const {owner}=shopIdentity(request), {id,runId}=await ctx.params;
    const shop=requireOwnedShop(owner,id);
    const cursor=new URL(request.url).searchParams.get("after")??request.headers.get("Last-Event-ID")??"0";
    return runEvents(owner,shop.merchant.id,runId,/^\d+$/.test(cursor)?Number(cursor):-1,request.signal);
  });
}
