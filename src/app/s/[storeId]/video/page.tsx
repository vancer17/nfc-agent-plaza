import { notFound } from "next/navigation";
import { CustomerServiceFrame, CustomerServiceUnavailable } from "@/components/customer/customer-service-frame";
import { customerPageMetadata } from "@/server/customer-site";
import { getShopStorefrontEntry, getStorefrontShop } from "@/server/shops/customer-entry";
import { isShopAppOpen } from "@/domain/shops";
import { VideoStudio } from "@/components/a2/video-studio";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ storeId: string }>; searchParams: Promise<{ job?: string | string[] }> };

export async function generateMetadata({ params }: Props) {
  const id = (await params).storeId;
  return customerPageMetadata(getStorefrontShop(id), "/s/" + encodeURIComponent(id) + "/video", "AI 帮我出片");
}

export default async function CustomerSVideoPage({ params, searchParams }: Props) {
  const id = (await params).storeId;
  const configuredShop = getStorefrontShop(id);
  if (!configuredShop) notFound();
  const homeHref = "/s/" + encodeURIComponent(id);
  if (!isShopAppOpen(configuredShop, "a2")) return <CustomerServiceUnavailable shop={configuredShop} homeHref={homeHref} title="AI 帮我出片" wide />;
  const entry = getShopStorefrontEntry(id);
  if (!entry) notFound();
  const { shop, card } = entry;
  const query = await searchParams;
  return <CustomerServiceFrame shop={shop} card={card} app="a2" homeHref={homeHref} title="AI 帮我出片" wide>
    <VideoStudio key={card.cardId} surface="tap" cardId={card.cardId} merchantName={shop.merchant.name} merchantId={shop.merchant.id} basePath={homeHref} initialJobId={typeof query.job === "string" ? query.job : undefined} />
  </CustomerServiceFrame>;
}
