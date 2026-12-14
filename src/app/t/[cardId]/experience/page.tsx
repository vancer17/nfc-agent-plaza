import { notFound } from "next/navigation";
import { CustomerServiceFrame } from "@/components/customer/customer-service-frame";
import { customerPageMetadata } from "@/server/customer-site";
import { getShopByCard } from "@/server/shops/store";
import { ExperienceFlow } from "@/components/a1/experience-flow";
import { publicShop } from "@/domain/shops";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ cardId: string }> };

export async function generateMetadata({ params }: Props) {
  const id = (await params).cardId.toUpperCase();
  return customerPageMetadata(getShopByCard(id), "/t/" + encodeURIComponent(id) + "/experience", "写到店评价");
}

export default async function CustomerTExperiencePage({ params }: Props) {
  const id = (await params).cardId.toUpperCase();
  const shop = getShopByCard(id);
  const card = shop?.cards.find(point => point.cardId === id);
  if (!shop || !card) notFound();
  const homeHref = "/t/" + encodeURIComponent(id);
  return <CustomerServiceFrame shop={shop} card={card} app="a1" homeHref={homeHref} title="写到店评价">
    <ExperienceFlow key={card.cardId} card={card} shop={publicShop(shop)} homeHref={homeHref} customer />
  </CustomerServiceFrame>;
}
