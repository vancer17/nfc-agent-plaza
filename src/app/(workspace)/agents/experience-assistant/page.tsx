/** 到店评价目录，仅展示经营者已开放评价的门店。 */
import { notFound } from "next/navigation";
import { ExperienceFlow } from "@/components/a1/experience-flow";
import { TapRecorder } from "@/components/a1/tap-recorder";
import { AgentExperienceLayout } from "@/components/agent-experience/agent-experience-layout";
import { readWorkspaceEntry, type WorkspaceQuery } from "@/components/agent-experience/workspace-entry";
import { workspaceAppHref } from "@/components/merchant-shell/navigation-items";
import { ShopAppDirectory } from "@/components/shops/app-directory";

export const dynamic = "force-dynamic";
export const metadata = { title: "到店评价 · AI 超市" };

/** 工作台内的到店评价入口，顾客旧书签由独立的公开目录处理。 */
export default async function WorkspaceReviews({ searchParams }: { searchParams: Promise<WorkspaceQuery> }) {
  const { card, shop, shops, overviewHref } = await readWorkspaceEntry("a1", await searchParams);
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
    <ExperienceFlow key={code} card={selected} shop={store} customer taskSource="directory" />
  </AgentExperienceLayout>;
}
