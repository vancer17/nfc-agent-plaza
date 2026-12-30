/** 线上门店的店长通话页。沿用线上来源统计，只有开放的门店才能签发匿名接待入口。 */
import { notFound } from "next/navigation";
import type { ReactElement } from "react";
import { XiaoheCall } from "@/components/a5/call/xiaohe-call";
import { CustomerServiceFrame, CustomerServiceUnavailable } from "@/components/customer/customer-service-frame";
import { isShopAppOpen } from "@/domain/shops";
import { customerPageMetadata } from "@/server/customer-site";
import { getShopStorefrontEntry, getStorefrontShop } from "@/server/shops/customer-entry";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ storeId: string }> };

/** 公开元数据只读，不创建线上卡号。 */
export async function generateMetadata({ params }: Props) {
  const id = (await params).storeId;
  return customerPageMetadata(getStorefrontShop(id), "/s/" + encodeURIComponent(id) + "/manager", "和小禾聊聊");
}

/** 签发线上入口前后均检查开放状态，防止关店与访问并发。 */
export default async function StoreManagerPage({ params }: Props): Promise<ReactElement> {
  const id = (await params).storeId;
  const configured = getStorefrontShop(id);
  if (!configured) notFound();
  const homeHref = "/s/" + encodeURIComponent(id);
  if (!isShopAppOpen(configured, "a5")) {
    return <CustomerServiceUnavailable shop={configured} homeHref={homeHref} title="和小禾聊聊" />;
  }
  const entry = getShopStorefrontEntry(id);
  if (!entry) notFound();
  const { shop, card } = entry;
  return <CustomerServiceFrame shop={shop} card={card} app="a5" homeHref={homeHref} title="和小禾聊聊">
    <XiaoheCall key={card.cardId} entry={{ cardId: card.cardId }} shopName={shop.merchant.name} backHref={homeHref} />
  </CustomerServiceFrame>;
}
