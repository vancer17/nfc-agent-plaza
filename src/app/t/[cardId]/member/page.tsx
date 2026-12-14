import { notFound } from "next/navigation";
import { CustomerServiceFrame } from "@/components/customer/customer-service-frame";
import { customerPageMetadata } from "@/server/customer-site";
import { getShopByCard } from "@/server/shops/store";
import { MemberFlow } from "@/components/a3/member-flow";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ cardId: string }> };

export async function generateMetadata({ params }: Props) {
  const id = (await params).cardId.toUpperCase();
  return customerPageMetadata(getShopByCard(id), "/t/" + encodeURIComponent(id) + "/member", "加入本店会员");
}

export default async function CustomerTMemberPage({ params }: Props) {
  const id = (await params).cardId.toUpperCase();
  const shop = getShopByCard(id);
  const card = shop?.cards.find(point => point.cardId === id);
  if (!shop || !card) notFound();
  const homeHref = "/t/" + encodeURIComponent(id);
  return <CustomerServiceFrame shop={shop} card={card} app="a3" homeHref={homeHref} title="加入本店会员">
    <MemberFlow key={card.cardId} surface="tap" cardId={card.cardId} shopId={shop.merchant.id} shopName={shop.merchant.name} pointLabel={card.pointLabel} hidePoint={card.pointType === "online"} homeHref={homeHref} />
  </CustomerServiceFrame>;
}
