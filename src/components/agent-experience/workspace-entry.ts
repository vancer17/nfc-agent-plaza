/** 工作台三项门店应用共用的入口校验。门店筛选只用于返回经营总览。 */
import "server-only";
import { notFound, redirect } from "next/navigation";
import { isShopAppOpen, publicShop, SHOP_APPLICATIONS, type ShopApp } from "@/domain/shops";
import { scopedShops } from "@/server/merchant-context";
import { requireWorkspacePath } from "@/server/workspace-page";
import { listPublicShops } from "@/server/shops/store";
import { workspaceAppHref, workspaceOverviewHref } from "@/components/merchant-shell/navigation-items";

export type WorkspaceQuery = { card?: string | string[]; shop?: string | string[]; job?: string | string[] };

/** 卡号和回跳门店均不得扩大账号的授权范围。 */
export async function readWorkspaceEntry(app: ShopApp, query: WorkspaceQuery) {
  const context = await requireWorkspacePath(SHOP_APPLICATIONS[app].workspace);
  const { card, shop } = query;
  if (card !== undefined && typeof card !== "string") notFound();
  const job = app === "a2" && typeof query.job === "string" ? query.job : undefined;
  const owned = scopedShops(context);
  if (shop !== undefined && (typeof shop !== "string" || !owned.some(store => store.merchant.id === shop))) {
    if (context.account) notFound();
    redirect(workspaceAppHref(app, undefined, card, job));
  }
  const shops = context.account ? owned.filter(store => isShopAppOpen(store, app)).map(publicShop) : listPublicShops(app);
  return { card, shop, shops, job, overviewHref: workspaceOverviewHref(shop) };
}
