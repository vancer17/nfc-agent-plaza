/** 单店试点绑定。门店归属由调用方验证，数据源选择完全由服务端配置决定。 */
import "server-only";
import { join, isAbsolute } from "node:path";
import type { ShopConfig } from "@/domain/shops";
import { shopDataRoot } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { refreshShopSnapshot } from "./host-snapshot";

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

export function prepareHostShop(shop:ShopConfig):string {
  const id=hostDatasource(shop);
  refreshShopSnapshot(join(shopDataRoot(),"shops.sqlite"),process.env.B1_HOST_DATA_FILE!,shop.merchant.id);
  return id;
}
