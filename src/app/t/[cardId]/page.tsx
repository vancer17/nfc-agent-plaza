/** 既有 NFC 入口继续保留实体点位归属，使用统一顾客页面。 */
import { notFound } from "next/navigation";
import { CustomerHome } from "@/components/customer/customer-home";
import { CustomerNotice, CustomerShell } from "@/components/customer/customer-shell";
import { customerPageMetadata } from "@/server/customer-site";
import { getShopByCard } from "@/server/shops/store";
export const dynamic = "force-dynamic";
type Props = { params: Promise<{ cardId: string }> };

export async function generateMetadata({ params }: Props) {
  const cardId = (await params).cardId.toUpperCase();
  return customerPageMetadata(getShopByCard(cardId), "/t/" + encodeURIComponent(cardId), "门店首页");
}
export default async function CardLandingPage({ params }: Props) {
  const cardId = (await params).cardId.toUpperCase();
  const shop = getShopByCard(cardId);
  if (!shop || shop.status === "draft") notFound();
  const basePath = "/t/" + encodeURIComponent(cardId);
  if (shop.status === "paused") return <CustomerShell shopName="门店页面" homeHref={basePath}>
    <CustomerNotice title="门店暂时停止开放">请稍后再来查看。</CustomerNotice>
  </CustomerShell>;
  const card = shop.cards.find(entry => entry.cardId === cardId);
  if (!card) notFound();
  return <CustomerHome shop={shop} card={card} basePath={basePath} />;
}
