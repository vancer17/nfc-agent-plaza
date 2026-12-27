/** 按经营者授权的真实内部反馈创建或复用回复任务。 */
import { b2Endpoint, b2Json, readB2Json } from "@/server/b2/http";
import { createB2Task } from "@/server/b2/repository";
import { sameShopOrigin, shopIdentity } from "@/server/shops/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 创建或返回现有任务；此接口不触发生成。 */
export function POST(request: Request): Promise<Response> {
  return b2Endpoint(/** 仅接受当前会话和本店真实反馈。 */ async (): Promise<Response> => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    return b2Json({ task: createB2Task(owner, await readB2Json(request)) }, 201);
  });
}
