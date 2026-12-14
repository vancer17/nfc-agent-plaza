/** 工作台目录与点位下的入会体验共用现有侧栏和手机菜单。 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { MemberFlow } from "@/components/a3/member-flow";
import { AgentExperienceLayout } from "@/components/agent-experience/agent-experience-layout";
import { readWorkspaceEntry, type WorkspaceQuery } from "@/components/agent-experience/workspace-entry";
import { workspaceAppHref } from "@/components/merchant-shell/navigation-items";
import { ShopAppDirectory } from "@/components/shops/app-directory";
import { listPublicShops } from "@/server/shops/store";

export const metadata: Metadata = { title: "碰入会 · AI 超市" };
export const dynamic = "force-dynamic";

export default async function MemberExperiencePage({ searchParams }: { searchParams: Promise<WorkspaceQuery> }) {
  const { card, shop, overviewHref } = await readWorkspaceEntry("a3", await searchParams);
  const shops = listPublicShops("a3");
  if (card === undefined) return <ShopAppDirectory app="a3" shops={shops} workspaceEntry={{ shop }} />;
  const points = shops.flatMap(shop => shop.cards.map(point => ({
    cardId: point.cardId, pointLabel: point.pointLabel, shopName: shop.merchant.name, shopId: shop.merchant.id,
  })));
  const selected = points.find(point => point.cardId === card.toUpperCase());
  if (!selected) notFound();
  return <AgentExperienceLayout title="碰入会" points={points} selected={selected} overviewHref={overviewHref}>
    <MemberFlow key={selected.cardId} {...selected} surface="workspace" homeHref={workspaceAppHref("a3", shop)} />
  </AgentExperienceLayout>;
}
