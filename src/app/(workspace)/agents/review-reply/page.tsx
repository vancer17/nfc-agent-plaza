/** B2 评价回复入口：沿用商家工作台，只向页面传递当前经营范围的门店。 */
import { headers } from "next/headers";
import type { ReactElement } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Store } from "lucide-react";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { B2Workspace } from "@/components/b2/workspace";
import { requireWorkspace } from "@/server/auth/page";
import { listOwnedShops } from "@/server/shops/store";
import styles from "@/components/b2/workspace.module.css";

export const metadata = { title: "评价回复 · AI 超市" };
export const dynamic = "force-dynamic";
/** 从反馈页或已收藏的任务链接直接打开相应抽屉。 */
interface PageQuery { shop?: string; feedback?: string; task?: string; }

/** 门店范围在服务端确定；每次接口操作还会重新验证实际数据归属。 */
export default async function Page({ searchParams }: { searchParams: Promise<PageQuery> }): Promise<ReactElement> {
  const query = await searchParams;
  const { owner } = requireWorkspace(await headers(), "/agents/review-reply", query);
  const shops = listOwnedShops(owner).map(/** 只传递选择器使用的门店信息。 */ ({ merchant }) => ({
    id: merchant.id, name: merchant.name, categoryLabel: merchant.categoryLabel,
  }));
  const selected = query.shop ? shops.find(/** 按当前经营者可见范围校验门店。 */ (shop): boolean => shop.id === query.shop) : shops[0];
  if (query.shop && !selected) notFound();
  if (!selected) return <div className={"b-workspace-page " + styles.page}>
    <MerchantPageHeader title="评价回复" />
    <section className={styles.main}><div className={styles.empty}>
      <div className={styles.emptyIcon}><Store size={27} aria-hidden /></div>
      <h2>还没有门店</h2>
      <div className={styles.emptyActions}><Link href="/merchant/stores" className="b-button-primary">前往门店管理</Link></div>
    </div></section>
  </div>;
  return <B2Workspace key={selected.id} shop={selected} shops={shops}
    initialFeedbackId={query.feedback} initialTaskId={query.task} />;
}
