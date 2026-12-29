/** 经营诊断只在工作台已授权的门店范围内恢复对话。 */
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Store } from "lucide-react";
import type { ReactElement } from "react";
import { resolveShopScope } from "@/domain/shop-scope";
import { requireWorkspace } from "@/server/auth/page";
import { listOwnedShops } from "@/server/shops/store";
import { diagnosisCapabilities } from "@/server/b1/capabilities";
import { groupPageScope } from "@/server/b1/group-scope";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { B1Workspace } from "@/components/b1/workspace";
import styles from "@/components/b1/diagnosis.module.css";

export const metadata = { title: "经营诊断 · AI 超市" };
export const dynamic = "force-dynamic";

interface PageQuery { shop?: string|string[]; scope?:string|string[]; period?: string; asOf?: string }

/** 解析查询和经营者身份，在授权范围内渲染工作台并提供主模型公开信息。 */
export default async function Page({searchParams}: {searchParams: Promise<PageQuery>}): Promise<ReactElement> {
  const query = await searchParams;
  const requestHeaders = await headers();
  const { owner } = requireWorkspace(requestHeaders, "/agents/operation-diagnosis", query);
  const shops = listOwnedShops(owner).map(({merchant}) => ({
    id: merchant.id, name: merchant.name, address: merchant.address, mapPin: merchant.mapPin ?? undefined,
  }));
  const scope = resolveShopScope(query,shops,requestHeaders);
  if (scope.type==="invalid") notFound();
  if (scope.type==="none") return <div className="b-workspace-page">
    <MerchantPageHeader title="经营诊断" />
    <section className={styles.empty}><Store size={28} aria-hidden="true"/>
      <h2>尚未登记门店</h2><p>登记门店后，可分析点位、顾客反馈和经营数据。</p>
      <Link href="/merchant/stores" className="b-button-primary">前往门店管理</Link>
    </section>
  </div>;
  const period = query.period === "lastWeek" ? "lastWeek" : "week";
  const initialAsOf = typeof query.asOf==="string" && query.asOf || new Date().toISOString();
  if (scope.type==="all") {
    const {clientKey,chatEnabled,processor}=groupPageScope(owner,shops);
    return <B1Workspace key={"all:"+clientKey} allScopeKey={clientKey} chatEnabled={chatEnabled} processor={processor}
      shops={shops} period={period} initialAsOf={initialAsOf}/>;
  }
  const selected = shops.find(shop=>shop.id===scope.shopId);
  if (!selected) notFound();
  return <B1Workspace key={selected.id} shop={selected} shops={shops}
    period={period} initialAsOf={initialAsOf} {...diagnosisCapabilities(selected.id)} />;
}
