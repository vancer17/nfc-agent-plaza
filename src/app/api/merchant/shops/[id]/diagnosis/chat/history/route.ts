/** 按当前经营者、门店及数据源管理可见会话。写操作校验同源并禁用跨请求缓存。 */
import { z } from "zod";
import { deleteHistory, historyDetail, loadHistory, manageHistory } from "@/server/b1/history";
import { readShopJson, sameShopOrigin, shopEndpoint, shopIdentity, ShopError } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";

export const runtime="nodejs";
export const dynamic="force-dynamic";
type Context={params:Promise<{id:string}>};
const actionSchema=z.object({
  sessionId:z.uuid(),action:z.enum(["pin","unpin","rename","archive","restore"]),title:z.string().max(72).optional(),
}).strict();
async function scope(request:Request,context:Context) {
  const shop=(await context.params).id;
  const { owner } = shopIdentity(request, "diagnosis.view", shop);
  requireOwnedShop(owner,shop);
  return {owner,shop};
}
export function GET(request:Request,context:Context) {
  return shopEndpoint(async()=>{
    const {owner,shop}=await scope(request,context);
    const params=new URL(request.url).searchParams,id=params.get("sessionId");
    return Response.json(id===null ? {sessions:await loadHistory(owner,shop,request.signal,params.get("archived")==="true")}
      : {session:await historyDetail(owner,shop,id,request.signal)});
  });
}
export function PATCH(request:Request,context:Context) {
  return shopEndpoint(async()=>{
    sameShopOrigin(request);
    const {owner,shop}=await scope(request,context);
    const body=actionSchema.safeParse(await readShopJson(request));
    if (!body.success) throw new ShopError(422,"请检查会话、管理操作与标题长度。");
    const {sessionId,action,title}=body.data;
    return Response.json({session:manageHistory(owner,shop,sessionId,action,title)});
  });
}
export function DELETE(request:Request,context:Context) {
  return shopEndpoint(async()=>{
    sameShopOrigin(request);
    const {owner,shop}=await scope(request,context);
    const id=z.uuid().safeParse(new URL(request.url).searchParams.get("sessionId"));
    if (!id.success) throw new ShopError(422,"请选择要删除的会话。");
    await deleteHistory(owner,shop,id.data);
    return Response.json({ok:true});
  });
}
