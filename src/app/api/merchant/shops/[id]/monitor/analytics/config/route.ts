/** 监控台独立的分析配置接口。对设备授权和来源的最终核验位于同店仓储事务。 */
import { analysisConfigSchema } from "@/domain/monitor-analytics";
import { requireMonitorAccess } from "@/server/monitor/access";
import { readAnalysisConfig, saveAnalysisConfig } from "@/server/monitor/repository";
import { readShopJson, sameShopOrigin, shopEndpoint, ShopError, shopIdentity } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 门店归属从当前用户和路由取得，不能由请求体指定。 */
type Context = { params: Promise<{ id: string }> };

/** 返回当前门店的有效规则，无需等待分析服务上线。 */
export function GET(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(/** 只向本店已解锁的会话下发标定。 */ async () => {
    sameShopOrigin(request);
    const { id } = await context.params;
    const auth = await requireMonitorAccess(request);
    return Response.json(readAnalysisConfig(shopIdentity(request).owner, id, auth));
  });
}

/** 整份配置按分析版本保存，修改区域不会重建视频墙。 */
export function PUT(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(/** 接收有界标定数据并验证来源尚未撤回。 */ async () => {
    sameShopOrigin(request);
    const { id } = await context.params;
    const auth = await requireMonitorAccess(request);
    const input = analysisConfigSchema.safeParse(await readShopJson(request));
    if (!input.success) throw new ShopError(422, "请检查分析参数、门线两侧和区域边界。");
    return Response.json(saveAnalysisConfig(shopIdentity(request).owner, id, auth, input.data));
  });
}
