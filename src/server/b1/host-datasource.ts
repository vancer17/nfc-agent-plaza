/** 单店试点绑定。门店归属由调用方验证，数据源选择完全由服务端配置决定。 */
import "server-only";
import { join, isAbsolute } from "node:path";
import { diagnosisWindows, type B1Period } from "@/domain/b1/evidence";
import type { ShopConfig } from "@/domain/shops";
import { shopDataRoot } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { refreshShopSnapshot } from "./host-snapshot";
import { readTraffic } from "./host-traffic";

/** 验证单店试点配置，返回授权门店专用的 Host 数据源 ID。 */
export function hostDatasource(shop: ShopConfig): string {
  const { B1_HOST_SHOP_ID, B1_HOST_DATA_FILE, B1_HOST_DATASOURCE_ID } = process.env;
  if (!B1_HOST_SHOP_ID || shop.merchant.id !== B1_HOST_SHOP_ID) {
    throw new ShopError(503, "本店尚未接入经营诊断数据源。");
  }
  if (!B1_HOST_DATA_FILE || !isAbsolute(B1_HOST_DATA_FILE) || !B1_HOST_DATASOURCE_ID) {
    throw new ShopError(503, "本店的分析数据源配置尚未完成。");
  }
  return B1_HOST_DATASOURCE_ID;
}

/** 使用会话锁定的统计时点和门店归属，在分析前统一刷新本轮数据。 */
export async function prepareHostShop(
  shop: ShopConfig, owner: string, period: B1Period, asOf: string, signal: AbortSignal,
): Promise<void> {
  hostDatasource(shop);
  const { B1_HOST_DATA_FILE, B1_TRAFFIC_SOCKET, B1_TRAFFIC_DOORS } = process.env;
  if (!B1_HOST_DATA_FILE) throw new ShopError(503, "分析数据源未配置。");
  const scope = { owner, shop: shop.merchant.id, windows: diagnosisWindows(period, new Date(asOf)) };
  const traffic = await readTraffic(scope, B1_TRAFFIC_SOCKET, B1_TRAFFIC_DOORS, signal);
  signal.throwIfAborted();
  refreshShopSnapshot(join(shopDataRoot(), "shops.sqlite"), B1_HOST_DATA_FILE, shop.merchant.id, traffic);
}
