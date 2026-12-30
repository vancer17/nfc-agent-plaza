/** B2 详情生成入口。旧客户端只在此处归一为结构化操作，先保存请求再按执行租约提交。 */
import { legacyB2Message } from "@/domain/b2/schema";
import { b2Endpoint, b2Json, readB2Json } from "@/server/b2/http";
import { B2GenerationError } from "@/server/b2/generate";
import { beginB2Run, failB2Run } from "@/server/b2/repository";
import { B2RunWarning, runB2Reply } from "@/server/b2/run";
import { RequestError } from "@/server/request";
import { sameShopOrigin, shopIdentity } from "@/server/shops/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 90;
/** 路由提供的任务编号，归属由仓储按当前经营者核对。 */
type Context = { params: Promise<{ id: string }> };

/** 保存当前经营者的改写要求，失败时仅向本人返回仍属当前任务的草稿。 */
export function POST(request: Request, context: Context): Promise<Response> {
  return b2Endpoint(/** 同源鉴权后按任务编号取得手动运行凭证。 */ async (): Promise<Response> => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    const { id } = await context.params;
    const input = await readB2Json(request);
    const legacy = legacyB2Message(input);
    if (legacy === "unbound_retry") throw new RequestError(422, "旧页面缺少重试编号，请刷新后核对要求再试。");
    const task = beginB2Run(owner, id, legacy ?? input);
    if (!task.run) throw new RequestError(409, "未取得本次回复的运行凭证。");
    try {
      return b2Json({ task: await runB2Reply(owner, task, { signal: request.signal }) });
    } catch (error) {
      const known = error instanceof B2GenerationError || error instanceof RequestError;
      const message = known ? error.message : "这次生成未能完成，已保留草稿和补充内容，请重试。";
      const cancelled = request.signal.aborted || (error instanceof B2GenerationError && error.code === "cancelled");
      const current = failB2Run(owner, id, task.run.id, cancelled ? null : message,
        error instanceof B2RunWarning ? error.verifyStore : undefined);
      return b2Json({ error: message, task: current }, known ? error.status : 502);
    }
  });
}
