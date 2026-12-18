import { acceptChatRun,findRun } from "@/server/b1/chat-runs";
import { readChatBody } from "@/server/b1/chat-body";
import { sameShopOrigin,shopEndpoint,shopIdentity } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";
export const runtime="nodejs";
export const dynamic="force-dynamic";
type Context={params:Promise<{id:string}>};
export function POST(request:Request,ctx:Context) {
  return shopEndpoint(async()=>{
    sameShopOrigin(request);
    const { id } = await ctx.params;
    const {owner}=shopIdentity(request, "diagnosis.view", id);
    const shop=requireOwnedShop(owner,id);
    const {body,file}=await readChatBody(request);
    const run=await acceptChatRun(body,owner,shop,request.headers.get("X-B1-Request-Id"),file);
    return Response.json(run,{status:202,headers:{"Cache-Control":"no-store"}});
  });
}
export function GET(request:Request,ctx:Context) {
  return shopEndpoint(async()=>{
    const { id } = await ctx.params;
    const {owner}=shopIdentity(request, "diagnosis.view", id);
    const shop=requireOwnedShop(owner,id);
    const q=new URL(request.url).searchParams;
    const run=q.has("requestId")?findRun(owner,shop.merchant.id,"request_id",q.get("requestId")):
      findRun(owner,shop.merchant.id,"session",q.get("sessionId"));
    return Response.json({run},{headers:{"Cache-Control":"no-store"}});
  });
}
