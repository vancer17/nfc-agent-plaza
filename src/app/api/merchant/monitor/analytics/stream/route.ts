/** 以单条同源连接订阅混合墙当前页，不创建新的播放或检测任务。 */
import { analysisResponse } from "@/server/monitor/analytics";
import { shopEndpoint } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return shopEndpoint(() => analysisResponse(request, undefined, true));
}
