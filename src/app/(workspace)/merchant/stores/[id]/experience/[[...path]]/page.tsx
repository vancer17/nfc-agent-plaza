import type { ReactNode } from "react";
import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { TapRecorder } from "@/components/a1/tap-recorder";
import { ExperienceFlow } from "@/components/a1/experience-flow";
import { VideoStudio } from "@/components/a2/video-studio";
import { XiaoheCall } from "@/components/a5/call/xiaohe-call";
import { MemberFlow } from "@/components/a3/member-flow";
import { AgentExperienceLayout } from "@/components/agent-experience/agent-experience-layout";
import { ReviewSetupHint } from "@/components/agent-experience/review-setup-hint";
import { merchantDestination, merchantExperienceHref } from "@/components/agent-experience/merchant-experience";
import { readSource, type StudioSearch } from "@/components/c1/navigation";
import { NewProject } from "@/components/c1/new-project";
import { ProjectLibrary } from "@/components/c1/project-library";
import { ProjectPage } from "@/components/c1/project-page";
import { workspaceAppHref, workspaceOverviewHref } from "@/components/merchant-shell/navigation-items";
import { Storefront } from "@/components/shops/storefront";
import { isShopAppOpen, publicShop, SHOP_APPLICATIONS } from "@/domain/shops";
import { requireWorkspace } from "@/server/auth/page";
import { ShopError } from "@/server/shops/http";
import { getShopStorefrontEntry, requireOwnedShop } from "@/server/shops/store";
import styles from "@/components/agent-experience/experience.module.css";

export const metadata = { title: "工作台体验 · AI 超市", robots: { index: false } };
type Props = { params: Promise<{ id: string; path?: string[] }>; searchParams: Promise<StudioSearch> };

async function ownedShop(id: string) {
  const { owner } = requireWorkspace(await headers(), "/merchant/stores/" + encodeURIComponent(id) + "/experience");
  try {
    return requireOwnedShop(owner, id);
  } catch (error) {
    if (error instanceof ShopError && error.status === 404) notFound();
    throw error;
  }
}

/** 已发布门店的真实体验。只有入口与返回位置属于工作台，素材和会员仍用本次匿名会话。 */
export default async function MerchantExperience({ params, searchParams }: Props) {
  const { id, path } = await params;
  const destination = merchantDestination(path);
  if (!destination) notFound();
  const saved = await ownedShop(id);
  const { app, cardId } = destination;
  const physical = saved.cards.find(point => point.cardId === cardId);
  if (cardId && !physical) notFound();
  const overviewHref = workspaceOverviewHref(id);
  const back = <Link replace className="b-button-secondary" href={overviewHref}>
    <ArrowLeft size={16} aria-hidden="true" />返回工作台
  </Link>;
  if (saved.status !== "active" || (app && !isShopAppOpen(saved, app))) {
    return <div className="b-workspace-page"><header className="b-page-header">
      <h1>{saved.status !== "active" ? "门店暂未开放" : "这项服务暂未开放"}</h1>{back}
    </header></div>;
  }

  // 线上入口由门店单独签发，不借用任何实体卡，也不允许通过查询参数替换点位。
  const entry = physical ? { shop: saved, card: physical } : getShopStorefrontEntry(id);
  if (!entry || entry.shop.status !== "active" || (app && !isShopAppOpen(entry.shop, app))) notFound();
  const { shop, card } = entry;
  const { name } = shop.merchant;
  const code = card.cardId;
  const basePath = merchantExperienceHref(id, cardId);
  const visible = publicShop(shop);
  if (destination.view === "home") {
    return <div className={`b-workspace-page ${styles.storeExperience}`}>
      <div className={styles.storeToolbar}>
        <div><strong>工作台体验</strong><p className={styles.storeNote}>展示已发布内容，访问和操作会正常记录。</p></div>
        {back}
      </div>
      <TapRecorder card={card} />
      <Storefront shop={{ ...visible, merchant: shop.merchant }} card={card} basePath={basePath}
        serviceHrefs={{
          a1: merchantExperienceHref(id, cardId, "a1"),
          a2: merchantExperienceHref(id, cardId, "a2"),
          a3: merchantExperienceHref(id, cardId, "a3"),
          a5: merchantExperienceHref(id, cardId, "a5"),
        }} />
    </div>;
  }

  const source = readSource(await searchParams);
  const location = { surface: "tap" as const, card: code, basePath, returnJob: source.returnJob };
  let content: ReactNode;
  switch (destination.view) {
    case "library":
      content = <ProjectLibrary location={location} fromA2 />;
      break;
    case "new":
      content = <NewProject location={location} card={code} collection={source.view === "library"} fromA2 />;
      break;
    case "project":
      content = <ProjectPage key={destination.workId} workId={destination.workId} location={location} source={source} />;
      break;
    case "service":
      if (app === "a1") {
        content = <>
          <ReviewSetupHint shopId={shop.merchant.id} savedCount={shop.merchant.reviewTargets.length}
            visibleCount={visible.merchant.reviewTargets.length} />
          <ExperienceFlow card={card} shop={visible} customer taskSource="directory" />
        </>;
      } else if (app === "a2") {
        content = <VideoStudio surface="tap" cardId={code} merchantName={name} merchantId={id}
          basePath={basePath} initialJobId={source.job} />;
      } else if (app === "a5") {
        content = <div className="h-[max(32rem,calc(100dvh-19rem))] min-w-0 overflow-hidden rounded-2xl">
          <XiaoheCall key={code} entry={{ cardId: code }} shopName={name}
            pointLabel={card.pointType === "online" ? undefined : card.pointLabel} backHref={basePath} />
        </div>;
      } else {
        content = <MemberFlow surface="workspace" cardId={code} shopId={id} shopName={name}
          pointLabel={card.pointLabel} hidePoint={card.pointType === "online"} homeHref={workspaceAppHref("a3", id)} />;
      }
  }
  const points = destination.view === "service" ? shop.cards.map(point => ({
    cardId: point.cardId, shopName: name, pointLabel: point.pointLabel,
    href: merchantExperienceHref(id, point.pointType === "online" ? undefined : point.cardId, app),
  })) : [];
  return <AgentExperienceLayout key={code} title={destination.view === "service" ? SHOP_APPLICATIONS[destination.app].name : "我的剪辑台"}
    overviewHref={overviewHref} selected={{ cardId: code, shopName: name, pointLabel: card.pointLabel }} points={points}>
    <TapRecorder card={card} />
    {content}
  </AgentExperienceLayout>;
}
