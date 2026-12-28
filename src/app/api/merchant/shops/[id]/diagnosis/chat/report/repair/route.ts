/** B1 报告补件。仅接受当前商户对原始业务轮次的请求，不接受模型参数或文件路径。 */
import { z } from "zod";
import { repairReport } from "@/server/b1/run-report";
import { readShopJson, sameShopOrigin, shopEndpoint, shopIdentity, ShopError } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const requestSchema = z.strictObject({ sessionId: z.uuid(), turnId: z.uuid() });

/** 按当前登录身份和路径中的门店校验已登记报告，返回实际可用的格式。 */
export function POST(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return shopEndpoint(
    /** 先验证写入来源，再检查调用者提交的轮次标识。 */
    async (): Promise<Response> => {
      sameShopOrigin(request);
      const { owner } = shopIdentity(request);
      const { id: shop } = await context.params;
      const parsed = requestSchema.safeParse(await readShopJson(request));
      if (!parsed.success) throw new ShopError(422, "请提供原报告的会话和轮次。");
      const report = await repairReport({ owner, shop, ...parsed.data }, request.signal);
      return Response.json({ report });
    },
  );
}
