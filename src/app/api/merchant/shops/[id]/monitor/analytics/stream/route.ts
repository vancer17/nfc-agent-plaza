/** 门店监控墙独立的同源分析事件流，不持有 WebRTC 播放会话。 */
import { analysisResponse } from "@/server/monitor/analytics";
import { shopEndpoint } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 为可见机位建立一个可撤销的只读订阅。 */
export function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return shopEndpoint(/** 门店从已绑定路径读取。 */ async () => analysisResponse(request, (await context.params).id, true));
}
