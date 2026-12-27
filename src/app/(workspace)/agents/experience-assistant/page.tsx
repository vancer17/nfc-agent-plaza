/** 到店评价目录，仅展示经营者已开放评价的门店。 */
import { notFound, redirect } from "next/navigation";
import { ExperienceFlow } from "@/components/a1/experience-flow";
import { TapRecorder } from "@/components/a1/tap-recorder";
import { AgentExperienceLayout } from "@/components/agent-experience/agent-experience-layout";
import { ReviewSetupHint } from "@/components/agent-experience/review-setup-hint";
import { readWorkspaceEntry, type WorkspaceQuery } from "@/components/agent-experience/workspace-entry";
import { workspaceAppHref } from "@/components/merchant-shell/navigation-items";
import { ShopAppDirectory } from "@/components/shops/app-directory";
import { isShopAppOpen } from "@/domain/shops";
import { getShopByCard, listPublicShops } from "@/server/shops/store";

export const dynamic = "force-dynamic";
export const metadata = { title: "到店评价 · AI 超市" };

type Query = WorkspaceQuery & { from?: string | string[] };

export default async function CustomerStores({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  // 旧书签仍走顾客页。来源只决定导航，不能扩大点位或门店的可见范围。
  if (query.from !== "workspace") {
    const { card } = query;
    if (card === undefined) return <ShopAppDirectory app="a1" shops={listPublicShops("a1")} />;
    if (typeof card !== "string") notFound();
    const store = getShopByCard(card);
    if (!store || !isShopAppOpen(store, "a1")) notFound();
    redirect("/t/" + encodeURIComponent(card.toUpperCase()) + "/experience");
  }

  const { card, shop, overviewHref, shops, reviewTargetCounts } = await readWorkspaceEntry("a1", query);
  if (card === undefined) return <ShopAppDirectory app="a1" shops={shops} workspaceEntry={{ shop }} />;

  const code = card.toUpperCase();
  const store = shops.find(item => item.cards.some(point => point.cardId === code));
  const selected = store?.cards.find(point => point.cardId === code);
  if (!store || !selected) notFound();

  const points = shops.flatMap(item => item.cards.map(point => ({
    cardId: point.cardId, pointLabel: point.pointLabel, shopName: item.merchant.name,
    href: workspaceAppHref("a1", shop, point.cardId),
  })));
  return <AgentExperienceLayout title="到店评价" points={points} overviewHref={overviewHref}
    selected={{ cardId: code, pointLabel: selected.pointLabel, shopName: store.merchant.name }}>
    <TapRecorder card={selected} />
    <ReviewSetupHint shopId={store.merchant.id} savedCount={reviewTargetCounts?.get(store.merchant.id)}
      visibleCount={store.merchant.reviewTargets.length} />
    <ExperienceFlow key={code} card={selected} shop={store} customer taskSource="directory" />
  </AgentExperienceLayout>;
}
