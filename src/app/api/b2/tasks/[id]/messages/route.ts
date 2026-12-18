/** B2 原生工具调用入口；商家输入先保存，完成后按运行租约提交完整结果。 */
import { b2Endpoint, b2Json, readB2Json } from "@/server/b2/http";
import { B2GenerationError, generateB2Reply } from "@/server/b2/generate";
import { beginB2Run, failB2Run, finishB2Run, getB2GenerationContext } from "@/server/b2/repository";
import { RequestError } from "@/server/request";
import { sameShopOrigin, shopIdentity } from "@/server/shops/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 90;
type Context = { params: Promise<{ id: string }> };

export function POST(request: Request, context: Context): Promise<Response> {
  return b2Endpoint(async () => {
    sameShopOrigin(request);
    const { owner, account } = shopIdentity(request, "reviews.manage");
    const { id } = await context.params;
    const task = beginB2Run(owner, id, await readB2Json(request), account?.shopIds);
    const runId = task.run!.id;
    try {
      const result = await generateB2Reply({
        ...getB2GenerationContext(owner, task), requestId: runId, signal: request.signal,
      });
      // 请求可能跨越会话失效或授权撤销，提交生成结果前重新检查。
      shopIdentity(request, "reviews.manage", task.shopId);
      return b2Json({ task: finishB2Run(owner, id, runId, result) });
    } catch (error) {
      const known = error instanceof B2GenerationError || error instanceof RequestError;
      const message = known ? error.message : "这次生成未能完成，已保留草稿和补充内容，请重试。";
      const current = failB2Run(owner, id, runId, message);
      shopIdentity(request, "reviews.manage", task.shopId);
      return b2Json({ error: message, task: current }, known ? error.status : 502);
    }
  });
}
