import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { CustomerServiceFrame, CustomerServiceUnavailable } from "@/components/customer/customer-service-frame";
import { customerPageMetadata } from "@/server/customer-site";
import { getShopStorefrontEntry, getStorefrontShop } from "@/server/shops/customer-entry";
import { isShopAppOpen } from "@/domain/shops";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ storeId: string }>; children: ReactNode };

export async function generateMetadata({ params }: Props) {
  const id = (await params).storeId;
  return customerPageMetadata(getStorefrontShop(id), "/s/" + encodeURIComponent(id) + "/studio", "我的剪辑台");
}

export default async function CustomerStudioLayout({ children, params }: Props) {
  const id = (await params).storeId;
  const configuredShop = getStorefrontShop(id);
  if (!configuredShop) notFound();
  const homeHref = "/s/" + encodeURIComponent(id);
  if (!isShopAppOpen(configuredShop, "a2")) return <CustomerServiceUnavailable shop={configuredShop} homeHref={homeHref} title="我的剪辑台" wide />;
  const entry = getShopStorefrontEntry(id);
  if (!entry) notFound();
  const { shop, card } = entry;
  return <CustomerServiceFrame shop={shop} card={card} app="a2" homeHref={homeHref} title="我的剪辑台" wide>
    {children}
  </CustomerServiceFrame>;
}
