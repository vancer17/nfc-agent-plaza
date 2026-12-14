/** 不依赖实体卡片的稳定门店主页。 */
import { notFound } from "next/navigation";
import { CustomerHome } from "@/components/customer/customer-home";
import { CustomerNotice, CustomerShell } from "@/components/customer/customer-shell";
import { customerPageMetadata } from "@/server/customer-site";
import { getShopStorefrontEntry } from "@/server/shops/customer-entry";
import { getStorefrontShop } from "@/server/shops/customer-entry";
export const dynamic = "force-dynamic";
type Props = { params: Promise<{ storeId: string }> };

export async function generateMetadata({ params }: Props) {
  const { storeId } = await params;
  return customerPageMetadata(getStorefrontShop(storeId), "/s/" + encodeURIComponent(storeId), "门店首页");
}
export default async function StoreHomePage({ params }: Props) {
  const { storeId } = await params;
  const raw = getStorefrontShop(storeId);
  if (!raw || raw.status === "draft") notFound();
  const homePath = "/s/" + encodeURIComponent(storeId);
  if (raw.status === "paused") return <CustomerShell shopName="门店页面" homeHref={homePath}>
    <CustomerNotice title="门店暂时停止开放">请稍后再来查看。</CustomerNotice>
  </CustomerShell>;
  const entry = getShopStorefrontEntry(storeId);
  if (!entry) notFound();
  return <CustomerHome shop={entry.shop} card={entry.card} basePath={homePath} />;
}
