/** 按需读取同一分析快照中的客流汇总及热度网格。 */
import { analysisResponse } from "@/server/monitor/analytics";
import { shopEndpoint } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 复用持续订阅的授权范围及结果校验。 */
export function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return shopEndpoint(/** 门店从已绑定路径读取。 */ async () => analysisResponse(request, (await context.params).id, false));
}
