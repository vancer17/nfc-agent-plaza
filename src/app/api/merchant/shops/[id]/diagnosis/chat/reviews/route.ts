/** 只读查询当前商家会话中导入的评价依据，支持按来源、日期和原文过滤。 */
import { readReviewPage } from "@/server/b1/reviews";
import { shopEndpoint, shopIdentity } from "@/server/shops/http";

export const runtime="nodejs";
export const dynamic="force-dynamic";
export function GET(request:Request,context:{params:Promise<{id:string}>}) {
  return shopEndpoint(async()=>{
    const {id:shop}=await context.params;
    const { owner } = shopIdentity(request, "diagnosis.view", shop);
    const params=new URL(request.url).searchParams;
    return Response.json(readReviewPage({owner,shop,session:params.get("sessionId")??""},params));
  });
}
