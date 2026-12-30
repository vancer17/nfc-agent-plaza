/** 碰卡出片工作台，按经营者开放的门店点位启动 AI 出片。 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { VideoStudio } from "@/components/a2/video-studio";
import { AgentExperienceLayout } from "@/components/agent-experience/agent-experience-layout";
import { readWorkspaceEntry, type WorkspaceQuery } from "@/components/agent-experience/workspace-entry";
import { ShopAppDirectory } from "@/components/shops/app-directory";

export const metadata: Metadata = { title: "碰卡出片 · AI 超市" };
export const dynamic = "force-dynamic";

/** 从当前可用目录选择点位，经营范围还须由服务端确认属于当前账号的已开通门店。 */
export default async function A2ExperiencePage({ searchParams }: { searchParams: Promise<WorkspaceQuery> }) {
  const { card, job, shop, overviewHref, shops, contentScope } = await readWorkspaceEntry("a2", await searchParams);
  if (card === undefined) return <ShopAppDirectory app="a2" shops={shops} workspaceEntry={{ shop, contentScope }} />;

  const code = card.toUpperCase();
  const points = shops.flatMap(shop => shop.cards.map(point => ({
    cardId: point.cardId, shopName: shop.merchant.name, merchantId: shop.merchant.id, pointLabel: point.pointLabel,
  })));
  const selected = points.find(point => point.cardId === code);
  if (!selected) notFound();

  return (
    <AgentExperienceLayout title="碰卡出片" selected={selected} points={points} overviewHref={overviewHref}>
      <VideoStudio surface="workspace" contentScope={contentScope} cardId={selected.cardId} merchantName={selected.shopName}
        merchantId={selected.merchantId} initialJobId={job} returnShop={shop} />
    </AgentExperienceLayout>
  );
}
