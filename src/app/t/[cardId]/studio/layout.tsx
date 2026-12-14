import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { CustomerServiceFrame } from "@/components/customer/customer-service-frame";
import { customerPageMetadata } from "@/server/customer-site";
import { getShopByCard } from "@/server/shops/store";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ cardId: string }>; children: ReactNode };

export async function generateMetadata({ params }: Props) {
  const id = (await params).cardId.toUpperCase();
  return customerPageMetadata(getShopByCard(id), "/t/" + encodeURIComponent(id) + "/studio", "我的剪辑台");
}

export default async function CustomerStudioLayout({ children, params }: Props) {
  const id = (await params).cardId.toUpperCase();
  const shop = getShopByCard(id);
  const card = shop?.cards.find(point => point.cardId === id);
  if (!shop || !card) notFound();
  return <CustomerServiceFrame shop={shop} card={card} app="a2" homeHref={"/t/" + encodeURIComponent(id)} title="我的剪辑台" wide>
    {children}
  </CustomerServiceFrame>;
}
