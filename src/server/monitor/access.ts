/** 监控沿用经营端登录态。设备密钥只在服务器与边缘服务之间使用。 */
import "server-only";
import { getServerRuntimeConfig } from "@/config/runtime";
import type { MonitorConfig, MonitorSource } from "@/domain/monitor";
import { resolveMerchantContext } from "@/server/merchant-context";
import { ShopError } from "@/server/shops/http";
import { readPrivateConfig, type PrivateMonitorConfig } from "./config";

/** 优先校验登录态，不向匿名请求暴露设备是否已配置。 */
export async function requireMonitorAccess(request: Request) {
  const { owner, sessionId } = resolveMerchantContext(request);
  try {
    const auth = await readPrivateConfig(getServerRuntimeConfig().monitor.privateConfigPath);
    return { owner, sessionId, auth };
  } catch {
    throw new ShopError(503, "监控服务暂不可用，请联系管理员检查监控接入。");
  }
}

/** 从已核验会话的同一份私有配置取出指定门店的源别名。 */
export function listMonitorSources(shopId: string, { sources }: PrivateMonitorConfig, config: MonitorConfig): MonitorSource[] {
  const names = new Map(config.cameras.map(c => [c.sourceId, c.name]));
  return sources.filter(s => s.shopId === shopId).map(({ id, sub }) => ({ id, label: names.get(id)!, hasSub: !!sub }));
}
