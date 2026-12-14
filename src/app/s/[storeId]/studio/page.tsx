import { readSource, type StudioSearch } from "@/components/c1/navigation";
import { ProjectLibrary } from "@/components/c1/project-library";
import { notFound } from "next/navigation";
import { getShopStorefrontEntry, getStorefrontShop } from "@/server/shops/customer-entry";
import { isShopAppOpen } from "@/domain/shops";

export default async function CustomerStudioPage({ params, searchParams }: { params: Promise<{ storeId: string }>; searchParams: Promise<StudioSearch> }) {
  const query = await searchParams;
  const id = (await params).storeId;
  const configuredShop = getStorefrontShop(id);
  if (!configuredShop) notFound();
  // 子页面可与布局并行执行，必须在自身检查开放状态后才解析线上入口。
  if (!isShopAppOpen(configuredShop, "a2")) return null;
  const entry = getShopStorefrontEntry(id);
  if (!entry) notFound();
  const card = entry.card.cardId;
  const source = readSource(query);
  return <ProjectLibrary key={card} location={{ surface: "tap", card, returnJob: source.returnJob, basePath: "/s/" + encodeURIComponent(id) }} fromA2 />;
}
