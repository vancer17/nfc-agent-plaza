import { notFound } from "next/navigation";
import { CustomerServiceFrame, CustomerServiceUnavailable } from "@/components/customer/customer-service-frame";
import { customerPageMetadata } from "@/server/customer-site";
import { getShopStorefrontEntry, getStorefrontShop } from "@/server/shops/customer-entry";
import { ExperienceFlow } from "@/components/a1/experience-flow";
import { isShopAppOpen, publicShop } from "@/domain/shops";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ storeId: string }> };

export async function generateMetadata({ params }: Props) {
  const id = (await params).storeId;
  return customerPageMetadata(getStorefrontShop(id), "/s/" + encodeURIComponent(id) + "/experience", "写到店评价");
}

export default async function CustomerSExperiencePage({ params }: Props) {
  const id = (await params).storeId;
  const configuredShop = getStorefrontShop(id);
  if (!configuredShop) notFound();
  const homeHref = "/s/" + encodeURIComponent(id);
  if (!isShopAppOpen(configuredShop, "a1")) return <CustomerServiceUnavailable shop={configuredShop} homeHref={homeHref} title="写到店评价" />;
  const entry = getShopStorefrontEntry(id);
  if (!entry) notFound();
  const { shop, card } = entry;
  return <CustomerServiceFrame shop={shop} card={card} app="a1" homeHref={homeHref} title="写到店评价">
    <ExperienceFlow key={card.cardId} card={card} shop={publicShop(shop)} homeHref={homeHref} customer />
  </CustomerServiceFrame>;
}
