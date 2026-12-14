import { ProjectPage } from "@/components/c1/project-page";
import { readSource, type StudioSearch } from "@/components/c1/navigation";
import { notFound } from "next/navigation";
import { getShopStorefrontEntry, getStorefrontShop } from "@/server/shops/customer-entry";
import { isShopAppOpen } from "@/domain/shops";

export default async function CustomerProjectPage({ params, searchParams }: {
  params: Promise<{ storeId: string; workId: string }>; searchParams: Promise<StudioSearch>;
}) {
  const [{ storeId: id, workId }, query] = await Promise.all([params, searchParams]);
  const configuredShop = getStorefrontShop(id);
  if (!configuredShop) notFound();
  // 子页面可与布局并行执行，必须在自身检查开放状态后才解析线上入口。
  if (!isShopAppOpen(configuredShop, "a2")) return null;
  const entry = getShopStorefrontEntry(id);
  if (!entry) notFound();
  const card = entry.card.cardId;
  const source = readSource(query);
  return <ProjectPage key={card + "/" + workId} workId={workId} location={{ surface: "tap", card, returnJob: source.returnJob, basePath: "/s/" + encodeURIComponent(id) }} source={source} />;
}
