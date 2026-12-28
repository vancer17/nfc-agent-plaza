/** B2 原生工具调用入口；商家输入先保存，完成后按运行租约提交完整结果。 */
import { b2Endpoint, b2Json, readB2Json } from "@/server/b2/http";
import { B2GenerationError } from "@/server/b2/generate";
import { beginB2Run, failB2Run } from "@/server/b2/repository";
import { runB2Reply } from "@/server/b2/run";
import { RequestError } from "@/server/request";
import { sameShopOrigin, shopIdentity } from "@/server/shops/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 90;
type Context = { params: Promise<{ id: string }> };

/** 保存当前经营者的改写要求，失败时仅向本人返回仍属当前任务的草稿。 */
export function POST(request: Request, context: Context): Promise<Response> {
  return b2Endpoint(/** 同源鉴权后按任务编号取得手动运行凭证。 */ async (): Promise<Response> => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    const { id } = await context.params;
    const task = beginB2Run(owner, id, await readB2Json(request));
    if (!task.run) throw new RequestError(409, "未取得本次回复的运行凭证。");
    try {
      return b2Json({ task: await runB2Reply(owner, task, { signal: request.signal }) });
    } catch (error) {
      const known = error instanceof B2GenerationError || error instanceof RequestError;
      const message = known ? error.message : "这次生成未能完成，已保留草稿和补充内容，请重试。";
      const current = failB2Run(owner, id, task.run.id, message);
      return b2Json({ error: message, task: current }, known ? error.status : 502);
    }
  });
}
