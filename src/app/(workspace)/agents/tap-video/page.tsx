/** 碰卡出片工作台，按经营者开放的门店点位启动 AI 出片。 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { VideoStudio } from "@/components/a2/video-studio";
import { AgentExperienceLayout } from "@/components/agent-experience/agent-experience-layout";
import { readWorkspaceEntry, type WorkspaceQuery } from "@/components/agent-experience/workspace-entry";
import { ShopAppDirectory } from "@/components/shops/app-directory";
import { listPublicShops } from "@/server/shops/store";

export const metadata: Metadata = { title: "碰卡出片 · AI 超市" };
export const dynamic = "force-dynamic";

/** 从公开目录选择点位，直达链接也只允许进入已开通应用的门店。 */
export default async function A2ExperiencePage({ searchParams }: { searchParams: Promise<WorkspaceQuery> }) {
  const { card, job, shop, overviewHref } = await readWorkspaceEntry("a2", await searchParams);
  const shops = listPublicShops("a2");
  if (card === undefined) return <ShopAppDirectory app="a2" shops={shops} workspaceEntry={{ shop }} />;

  const code = card.toUpperCase();
  const points = shops.flatMap(shop => shop.cards.map(point => ({
    cardId: point.cardId, shopName: shop.merchant.name, merchantId: shop.merchant.id, pointLabel: point.pointLabel,
  })));
  const selected = points.find(point => point.cardId === code);
  if (!selected) notFound();

  return (
    <AgentExperienceLayout title="碰卡出片" selected={selected} points={points} overviewHref={overviewHref}>
      <VideoStudio surface="workspace" cardId={selected.cardId} merchantName={selected.shopName} merchantId={selected.merchantId} initialJobId={job} returnShop={shop} />
    </AgentExperienceLayout>
  );
}
