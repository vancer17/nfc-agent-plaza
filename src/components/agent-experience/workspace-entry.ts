/** 工作台三项门店应用共用的入口校验。门店筛选只用于返回经营总览。 */
import "server-only";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { isShopAppOpen, publicShop, type ShopApp } from "@/domain/shops";
import { getSessionInfo } from "@/server/merchant-context";
import { requireWorkspace } from "@/server/auth/page";
import { listOwnedShops, listPublicShops } from "@/server/shops/store";
import { workspaceAppHref, workspaceOverviewHref } from "@/components/merchant-shell/navigation-items";

export type WorkspaceQuery = { card?: string | string[]; shop?: string | string[]; job?: string | string[] };

export async function readWorkspaceEntry(app: ShopApp, query: WorkspaceQuery) {
  const { card, shop } = query;
  if (card !== undefined && typeof card !== "string") notFound();
  const job = app === "a2" && typeof query.job === "string" ? query.job : undefined;
  const incoming = await headers();
  // 出片、入会的历史公开目录仍面向游客。带经营范围或明确来自工作台时必须登录。
  const workspace = app === "a1" || shop !== undefined || getSessionInfo(incoming).user;
  const stores = workspace ? listOwnedShops(requireWorkspace(incoming, workspaceAppHref(app).split("?")[0], query).owner) : null;
  if (shop !== undefined) {
    if (typeof shop !== "string" || !stores?.some(store => store.merchant.id === shop)) {
      redirect(workspaceAppHref(app, undefined, card, job));
    }
  }
  const shops = stores ? stores.filter(store => isShopAppOpen(store, app)).map(publicShop) : listPublicShops(app);
  return { card, shop, job, shops, overviewHref: workspaceOverviewHref(shop) };
}
