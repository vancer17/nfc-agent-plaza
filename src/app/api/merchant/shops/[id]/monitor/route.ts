/** 单店监控接口。读取机位、布局和设备树，布局写入不修改设备树。 */
import { monitorLayoutSchema } from "@/domain/monitor";
import { listMonitorSources, requireMonitorAccess } from "@/server/monitor/access";
import type { PrivateMonitorConfig } from "@/server/monitor/config";
import { readMonitorConfig, saveMonitorLayout } from "@/server/monitor/repository";
import { readMonitorTree } from "@/server/monitor/tree";
import { readShopJson, sameShopOrigin, shopEndpoint, ShopError, shopIdentity } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 单店路由的门店标识。 */
type Context = { params: Promise<{ id: string }> };

/** 一次请求使用同一份清单快照，门店归属由仓储在读取布局时核验。 */
async function monitorScope(request: Request, context: Context): Promise<{
  owner: string; shopId: string; auth: PrivateMonitorConfig;
}> {
  sameShopOrigin(request);
  const auth = await requireMonitorAccess(request);
  const { owner } = shopIdentity(request);
  const { id: shopId } = await context.params;
  return { owner, shopId, auth };
}

/** 返回本店自动发现的机位和已保存的画面布局。 */
export function GET(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(/** 清单仅投影本店可显示的名称与码流选项。 */ async () => {
    const { owner, shopId, auth } = await monitorScope(request, context);
    const config = readMonitorConfig(owner, shopId, auth);
    const tree = readMonitorTree(owner, shopId, auth);
    return Response.json({ config, sources: listMonitorSources(shopId, auth, config), tree });
  });
}

/** 严格拒绝旧客户端提交的机位字段，按版本提交后返回完整的新快照。 */
export function PUT(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(/** 更新布局不会修改机位、视频地址或分析标定。 */ async () => {
    const { owner, shopId, auth } = await monitorScope(request, context);
    const input = monitorLayoutSchema.safeParse(await readShopJson(request));
    if (!input.success) throw new ShopError(422, "请检查分屏布局和画面顺序。");
    const config = saveMonitorLayout(owner, shopId, auth, input.data);
    const tree = readMonitorTree(owner, shopId, auth);
    return Response.json({ config, sources: listMonitorSources(shopId, auth, config), tree });
  });
}
