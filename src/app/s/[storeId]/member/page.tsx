import { notFound } from "next/navigation";
import { CustomerServiceFrame, CustomerServiceUnavailable } from "@/components/customer/customer-service-frame";
import { customerPageMetadata } from "@/server/customer-site";
import { getShopStorefrontEntry, getStorefrontShop } from "@/server/shops/customer-entry";
import { isShopAppOpen } from "@/domain/shops";
import { MemberFlow } from "@/components/a3/member-flow";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ storeId: string }> };

export async function generateMetadata({ params }: Props) {
  const id = (await params).storeId;
  return customerPageMetadata(getStorefrontShop(id), "/s/" + encodeURIComponent(id) + "/member", "加入本店会员");
}

export default async function CustomerSMemberPage({ params }: Props) {
  const id = (await params).storeId;
  const configuredShop = getStorefrontShop(id);
  if (!configuredShop) notFound();
  const homeHref = "/s/" + encodeURIComponent(id);
  if (!isShopAppOpen(configuredShop, "a3")) return <CustomerServiceUnavailable shop={configuredShop} homeHref={homeHref} title="加入本店会员" />;
  const entry = getShopStorefrontEntry(id);
  if (!entry) notFound();
  const { shop, card } = entry;
  return <CustomerServiceFrame shop={shop} card={card} app="a3" homeHref={homeHref} title="加入本店会员">
    <MemberFlow key={card.cardId} surface="tap" cardId={card.cardId} shopId={shop.merchant.id} shopName={shop.merchant.name} pointLabel={card.pointLabel} hidePoint={card.pointType === "online"} homeHref={homeHref} />
  </CustomerServiceFrame>;
}
