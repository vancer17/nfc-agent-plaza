import { notFound } from "next/navigation";
import { CustomerServiceFrame } from "@/components/customer/customer-service-frame";
import { customerPageMetadata } from "@/server/customer-site";
import { getShopByCard } from "@/server/shops/store";
import { VideoStudio } from "@/components/a2/video-studio";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ cardId: string }>; searchParams: Promise<{ job?: string | string[] }> };

export async function generateMetadata({ params }: Props) {
  const id = (await params).cardId.toUpperCase();
  return customerPageMetadata(getShopByCard(id), "/t/" + encodeURIComponent(id) + "/video", "AI 帮我出片");
}

export default async function CustomerTVideoPage({ params, searchParams }: Props) {
  const id = (await params).cardId.toUpperCase();
  const shop = getShopByCard(id);
  const card = shop?.cards.find(point => point.cardId === id);
  if (!shop || !card) notFound();
  const homeHref = "/t/" + encodeURIComponent(id);
  const query = await searchParams;
  return <CustomerServiceFrame shop={shop} card={card} app="a2" homeHref={homeHref} title="AI 帮我出片" wide>
    <VideoStudio key={card.cardId} surface="tap" cardId={card.cardId} merchantName={shop.merchant.name} merchantId={shop.merchant.id} basePath={homeHref} initialJobId={typeof query.job === "string" ? query.job : undefined} />
  </CustomerServiceFrame>;
}
