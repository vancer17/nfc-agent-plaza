/** 回复任务读取与编辑；草稿、复制和实际处理分别登记，复制无需文案确认。 */
import { b2Endpoint, b2Json, readB2Json } from "@/server/b2/http";
import { getB2Task, patchB2Task } from "@/server/b2/repository";
import { sameShopOrigin, shopIdentity } from "@/server/shops/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

export function GET(request: Request, context: Context): Promise<Response> {
  return b2Endpoint(async () => b2Json({ task: getB2Task(shopIdentity(request).owner, (await context.params).id) }));
}

export function PATCH(request: Request, context: Context): Promise<Response> {
  return b2Endpoint(async () => {
    sameShopOrigin(request);
    return b2Json({ task: patchB2Task(shopIdentity(request).owner, (await context.params).id, await readB2Json(request)) });
  });
}
