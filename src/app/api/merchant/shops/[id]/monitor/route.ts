/** 工作台单店监控配置接口。仅接受已授权设备的源标识，浏览器不读写媒体地址。 */
import { monitorConfigSchema, type MonitorConfig, type MonitorSource } from "@/domain/monitor";
import { listMonitorSources, requireMonitorAccess } from "@/server/monitor/access";
import { readMonitorConfig, saveMonitorConfig } from "@/server/monitor/repository";
import { readShopJson, sameShopOrigin, shopEndpoint, ShopError, shopIdentity } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 单店路由的门店标识。 */
type Context = { params: Promise<{ id: string }> };

/** 读取私有源列表前，先校验访问会话、请求来源和当前经营者的门店归属。 */
async function monitorScope(request: Request, context: Context): Promise<{
  owner: string; shopId: string; sources: MonitorSource[];
}> {
  sameShopOrigin(request);
  const authorized = await requireMonitorAccess(request);
  const { owner } = shopIdentity(request);
  const { id: shopId } = await context.params;
  requireOwnedShop(owner, shopId);
  return { owner, shopId, sources: listMonitorSources(shopId, authorized) };
}

/** 已撤回的源可原位保留或停用，便于逐个清理。禁止新增、换绑和重新启用未授权源。 */
function checkBindings(owner: string, shopId: string, config: MonitorConfig, sources: MonitorSource[]): void {
  const allowed = new Set(sources.map(source => source.id));
  const missing = config.cameras.filter(camera => !allowed.has(camera.sourceId));
  if (!missing.length) return;
  const previous = readMonitorConfig(owner, shopId);
  for (const camera of missing) {
    const prior = previous.cameras.find(item => item.id === camera.id && item.sourceId === camera.sourceId);
    if (!prior || (camera.enabled && !prior.enabled)) {
      throw new ShopError(422, "该视频源未在本店登记，请刷新后重新选择。");
    }
  }
}

/** 返回当前经营者可管理的门店配置和机位选择列表。 */
export function GET(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(async () => {
    const { owner, shopId, sources } = await monitorScope(request, context);
    return Response.json({ config: readMonitorConfig(owner, shopId), sources });
  });
}

/** 校验整份机位与布局配置，按版本提交后返回完整的新快照。 */
export function PUT(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(async () => {
    const { owner, shopId, sources } = await monitorScope(request, context);
    const input = monitorConfigSchema.safeParse(await readShopJson(request));
    if (!input.success) throw new ShopError(422, "请检查机位配置、分屏布局和画面顺序。");
    checkBindings(owner, shopId, input.data, sources);
    return Response.json({ config: saveMonitorConfig(owner, shopId, input.data), sources });
  });
}
