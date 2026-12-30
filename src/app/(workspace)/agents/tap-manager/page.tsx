/** A5 经营端只允许登录后的本店管理者访问。线上顾客和实体点位使用独立公开路由。 */
import type { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactElement } from "react";
import { ManagerSettings } from "@/components/a5/manager/manager-settings";
import { workspaceAppHref } from "@/components/merchant-shell/navigation-items";
import { catalogItemTypeLabel } from "@/domain/catalog-items";
import { requireWorkspace } from "@/server/auth/page";
import { listOwnedShops } from "@/server/shops/store";
import { readSettings } from "@/server/a5/profile";

export const metadata: Metadata = { title: "碰卡 AI 店长 · AI 超市", robots: { index: false } };
export const dynamic = "force-dynamic";

/** 只向当前门店的表单传递可编辑字段，避免将其他门店配置和内部标签交给前端。 */
export default async function ManagerPage({ searchParams }: {
  searchParams: Promise<{ shop?: string | string[] }>;
}): Promise<ReactElement> {
  const query = await searchParams;
  const { owner } = requireWorkspace(await headers(), workspaceAppHref("a5"), query);
  const stores = listOwnedShops(owner);
  const shop = query.shop === undefined ? stores[0] : stores.find(/** 只接受当前经营者的门店。 */ entry =>
    entry.merchant.id === query.shop);
  if (!shop && query.shop !== undefined) redirect(workspaceAppHref("a5"));
  if (!shop) return <div className="b-workspace-page">
    <h1>碰卡 AI 店长</h1>
    <section className="b-panel grid justify-items-start gap-4 p-6">
      <h2 className="font-semibold">先为小禾选择一家门店</h2>
      <p>创建门店后，补充想向顾客介绍的内容，就能试用小禾。</p>
      <Link className="b-button-primary" href="/merchant/stores">前往门店管理</Link>
    </section>
  </div>;
  const { id, name, address, businessHours, description } = shop.merchant;
  return <ManagerSettings key={id} initial={readSettings(owner, id)}
    stores={stores.map(/** 选店只需要名称和标识。 */ ({ merchant }) => ({ id: merchant.id, name: merchant.name }))}
    shop={{ id, name, address, businessHours, description, status: shop.status,
      points: shop.cards.map(/** 提供指定点位配置与体验所需信息。 */ ({ pointLabel, pointId, cardId }) => ({ pointLabel, pointId, cardId })),
      items: shop.items.map(/** 仅取显示名称，另填公开项目说明。 */ item =>
        ({ id: item.id, name: item.name, typeLabel: catalogItemTypeLabel(item) })),
    }} />;
}
