import { authorizedDiagnosisStream } from "@/server/b1/authorized-stream";
import { runEvents } from "@/server/b1/chat-runs";
import { shopEndpoint,shopIdentity } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export function GET(request:Request,ctx:{params:Promise<{id:string;runId:string}>}) {
  return shopEndpoint(async()=>{
    const {id,runId}=await ctx.params;
    const { owner } = shopIdentity(request, "diagnosis.view", id);
    const shop=requireOwnedShop(owner,id);
    const cursor=new URL(request.url).searchParams.get("after")??request.headers.get("Last-Event-ID")??"0";
    const events = runEvents(owner, shop.merchant.id, runId, /^\d+$/.test(cursor) ? Number(cursor) : -1, request.signal);
    return authorizedDiagnosisStream(request, id, events);
  });
}
