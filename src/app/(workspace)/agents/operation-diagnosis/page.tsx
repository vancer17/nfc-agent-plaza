/** B1 私有经营工作台。从统一经营上下文读取门店选项。 */
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Store } from "lucide-react";
import { resolveMerchantContext } from "@/server/merchant-context";
import { listOwnedShops } from "@/server/shops/store";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { B1Workspace } from "@/components/b1/workspace";
import styles from "@/components/b1/diagnosis.module.css";

export const metadata = { title: "经营诊断 · AI 超市" };
export const dynamic = "force-dynamic";

interface PageQuery { shop?: string; period?: string; asOf?: string }

export default async function Page({searchParams}: {searchParams: Promise<PageQuery>}) {
  const query = await searchParams;
  const { owner } = resolveMerchantContext(await headers());
  const shops = listOwnedShops(owner).map(({merchant}) => ({
    id: merchant.id, name: merchant.name, address: merchant.address, mapPin: merchant.mapPin ?? undefined,
  }));
  const selected = query.shop ? shops.find(shop => shop.id === query.shop) : shops[0];
  if (query.shop && !selected) notFound();
  if (!selected) return <div className="b-workspace-page">
    <MerchantPageHeader title="经营诊断" />
    <section className={styles.empty}><Store size={28} aria-hidden="true"/>
      <h2>尚未登记门店</h2><p>登记门店后，可分析点位、顾客反馈和经营数据。</p>
      <Link href="/merchant/stores" className="b-button-primary">前往门店管理</Link>
    </section>
  </div>;
  const period = query.period === "lastWeek" ? "lastWeek" : "week";
  return <B1Workspace key={selected.id} shop={selected} shops={shops}
    period={period} initialAsOf={query.asOf || new Date().toISOString()} chatEnabled={selected.id === process.env.B1_HOST_SHOP_ID?.trim()} />;
}
