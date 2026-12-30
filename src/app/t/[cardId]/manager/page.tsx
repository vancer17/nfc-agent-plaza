/** 实体碰卡的店长通话页。只接受有效的门店点位，身份与具体接待内容由通话接口重新核验。 */
import { notFound } from "next/navigation";
import type { ReactElement } from "react";
import { XiaoheCall } from "@/components/a5/call/xiaohe-call";
import { CustomerServiceFrame } from "@/components/customer/customer-service-frame";
import { customerPageMetadata } from "@/server/customer-site";
import { getShopByCard } from "@/server/shops/store";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ cardId: string }> };

/** 分享时匹配顾客的原始实体点位。 */
export async function generateMetadata({ params }: Props) {
  const id = (await params).cardId.toUpperCase();
  return customerPageMetadata(getShopByCard(id), "/t/" + encodeURIComponent(id) + "/manager", "和小禾聊聊");
}

/** 撤销的卡号不回退到同店其他点位。 */
export default async function TapManagerPage({ params }: Props): Promise<ReactElement> {
  const id = (await params).cardId.toUpperCase();
  const shop = getShopByCard(id);
  const card = shop?.cards.find(/** 线上入口使用独立页面。 */ point => point.cardId === id && point.pointType !== "online");
  if (!shop || !card) notFound();
  const homeHref = "/t/" + encodeURIComponent(id);
  return <CustomerServiceFrame shop={shop} card={card} app="a5" homeHref={homeHref} title="和小禾聊聊">
    <XiaoheCall key={id} entry={{ cardId: id }} shopName={shop.merchant.name} pointLabel={card.pointLabel} backHref={homeHref} />
  </CustomerServiceFrame>;
}
