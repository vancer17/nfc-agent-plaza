/** 工作台三项门店应用共用的入口校验。门店筛选只用于返回经营总览。 */
import "server-only";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import type { ContentScope } from "@/domain/a2/content-scope";
import { isShopAppOpen, publicShop, type ShopApp } from "@/domain/shops";
import { getSessionInfo } from "@/server/merchant-context";
import { requireWorkspace } from "@/server/auth/page";
import { listOwnedShops, listPublicShops } from "@/server/shops/store";
import { workspaceAppHref, workspaceOverviewHref } from "@/components/merchant-shell/navigation-items";

/** 出片的入口范围只随业务目录传递，不能指定账号或替代登录检查。 */
export type WorkspaceQuery = {
  card?: string | string[]; shop?: string | string[]; job?: string | string[];
  contentScope?: string | string[];
};

/** 仅在登录并筛出自有门店后标记经营目录，历史无范围点位链接仍恢复顾客会话。 */
export async function readWorkspaceEntry(app: ShopApp, query: WorkspaceQuery) {
  const { card, shop } = query;
  if (card !== undefined && typeof card !== "string") notFound();
  const scope = app === "a2" ? query.contentScope : undefined;
  if (scope !== undefined && scope !== "merchant" && scope !== "customer") notFound();
  const job = app === "a2" && typeof query.job === "string" ? query.job : undefined;
  const incoming = await headers();
  // 出片、入会的历史公开目录仍面向游客。带经营范围或明确来自工作台时必须登录。
  const workspace = app === "a1" || shop !== undefined || scope === "merchant" || getSessionInfo(incoming).user;
  const stores = workspace ? listOwnedShops(requireWorkspace(incoming, workspaceAppHref(app).split("?")[0], query).owner) : null;
  const contentScope: ContentScope = app === "a2" && stores && (scope === "merchant" || (card === undefined && scope === undefined))
    ? "merchant" : "customer";
  if (shop !== undefined) {
    if (typeof shop !== "string" || !stores?.some(store => store.merchant.id === shop)) {
      const destination = new URL(workspaceAppHref(app, undefined, card, job), "http://workspace.internal");
      if (scope) destination.searchParams.set("contentScope", scope);
      redirect(destination.pathname + destination.search);
    }
  }
  const shops = stores ? stores.filter(store => isShopAppOpen(store, app)).map(publicShop) : listPublicShops(app);
  // 只在工作台按点位体验评价时比较保存数和公开数。配置详情不传给顾客组件。
  const reviewTargetCounts = app === "a1" && card && stores
    ? new Map(stores.map(/** 经营总览筛选与实际体验的门店可能不同。 */ ({ merchant }) =>
      [merchant.id, merchant.reviewTargets.length] as const))
    : undefined;
  return { card, shop, job, shops, contentScope, reviewTargetCounts, overviewHref: workspaceOverviewHref(shop) };
}
