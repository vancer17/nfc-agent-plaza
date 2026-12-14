/** 工作台三项门店应用共用的入口校验。门店筛选只用于返回经营总览。 */
import "server-only";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import type { ShopApp } from "@/domain/shops";
import { resolveMerchantContext } from "@/server/merchant-context";
import { listOwnedShops } from "@/server/shops/store";
import { workspaceAppHref, workspaceOverviewHref } from "@/components/merchant-shell/navigation-items";

export type WorkspaceQuery = { card?: string | string[]; shop?: string | string[]; job?: string | string[] };

export async function readWorkspaceEntry(app: ShopApp, query: WorkspaceQuery) {
  const { card, shop } = query;
  if (card !== undefined && typeof card !== "string") notFound();
  const job = app === "a2" && typeof query.job === "string" ? query.job : undefined;
  if (shop !== undefined) {
    const { owner } = resolveMerchantContext(await headers());
    if (typeof shop !== "string" || !listOwnedShops(owner).some(store => store.merchant.id === shop)) {
      redirect(workspaceAppHref(app, undefined, card, job));
    }
  }
  return { card, shop, job, overviewHref: workspaceOverviewHref(shop) };
}
