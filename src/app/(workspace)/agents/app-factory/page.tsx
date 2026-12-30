/** 工作台应用工厂入口。只下发当前会话已授权门店的编号和名称。 */
import type { ReactElement } from "react";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { FactoryWorkspace } from "@/components/app-factory/workspace";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { factoryConfigured } from "@/config/factory-baserow";
import { factoryPath } from "@/domain/agent-catalog";
import { resolveShopScope } from "@/domain/shop-scope";
import { requireWorkspace } from "@/server/auth/page";
import { listOwnedShops } from "@/server/shops/store";

export const metadata = { title: "AI 应用工厂 · AI 超市" };
export const dynamic = "force-dynamic";

/** 没有门店时引导登记；多店目录不自动选中一家门店写入。 */
export default async function FactoryPage({ searchParams }: {
  searchParams: Promise<{ shop?: string | string[]; scope?: string | string[] }>;
}): Promise<ReactElement> {
  const query = await searchParams;
  const request = await headers();
  const { owner } = requireWorkspace(request, factoryPath, query);
  if (!factoryConfigured()) notFound();
  const shops = listOwnedShops(owner).map(/** 排除门店私有配置及顾客资料。 */ ({ merchant }) =>
    ({ id: merchant.id, name: merchant.name }));
  const scope = resolveShopScope(query, shops, request);
  if (scope.type === "invalid") notFound();
  if (scope.type === "none") return <div className="b-workspace-page">
    <MerchantPageHeader title="AI 应用工厂" />
    <p>登记第一家门店后，就能用单据和表格搭建应用。</p>
    <Link className="b-button-primary" href="/merchant/stores">前往门店管理</Link>
  </div>;
  const selected = scope.type === "single" ? shops.find(/** 已在归属清单核验。 */ shop => shop.id === scope.shopId) : null;
  return <FactoryWorkspace shopId={selected?.id ?? null} shopName={selected?.name ?? "所有门店"} shops={shops} />;
}
