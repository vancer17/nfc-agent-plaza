/** 门店级与实体点位入口共用同一个顾客主页。 */
import type { NfcCard } from "@/domain/a1/schema";
import { publicShop, type ShopConfig } from "@/domain/shops";
import { TapRecorder } from "@/components/a1/tap-recorder";
import { Storefront } from "@/components/shops/storefront";
import { CustomerShell } from "./customer-shell";

export function CustomerHome({ shop, card, basePath }: { shop: ShopConfig; card: NfcCard; basePath: string }) {
  const visible = publicShop(shop);
  return <CustomerShell shopName={shop.merchant.name} homeHref={basePath} storefront>
    <TapRecorder card={card} />
    <Storefront shop={{ ...visible, merchant: shop.merchant }} card={card} basePath={basePath} />
  </CustomerShell>;
}
