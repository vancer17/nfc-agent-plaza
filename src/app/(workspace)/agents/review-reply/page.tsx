/** B2 评价回复入口：沿用商家工作台，只向页面传递当前经营范围的门店。 */
import Link from "next/link";
import { notFound } from "next/navigation";
import { Store } from "lucide-react";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { B2Workspace } from "@/components/b2/workspace";
import { hasMerchantPermission, scopedShops } from "@/server/merchant-context";
import { requireWorkspacePath } from "@/server/workspace-page";
import styles from "@/components/b2/workspace.module.css";

export const metadata = { title: "评价回复 · AI 超市" };
export const dynamic = "force-dynamic";
interface PageQuery { shop?: string; feedback?: string; task?: string; mode?: string; }

/** 门店范围在服务端确定；每次接口操作还会重新验证实际数据归属。 */
export default async function Page({ searchParams }: { searchParams: Promise<PageQuery> }) {
  const query = await searchParams;
  const context = await requireWorkspacePath("/agents/review-reply", query.shop);
  const shops = scopedShops(context).map(({ merchant }) => ({
    id: merchant.id, name: merchant.name, categoryLabel: merchant.categoryLabel,
  }));
  const selected = query.shop ? shops.find(shop => shop.id === query.shop) : shops[0];
  if (query.shop && !selected) notFound();
  if (!selected) return <div className={"b-workspace-page " + styles.page}>
    <MerchantPageHeader title="评价回复" />
    <section className={styles.main}><div className={styles.empty}>
      <div className={styles.emptyIcon}><Store size={27} aria-hidden /></div>
      <h2>先选择你的门店</h2><p>登记门店后，可以处理顾客反馈、保存回复口吻，也可以练习应对不同的评价。</p>
      <div className={styles.emptyActions}>{hasMerchantPermission(context, "store.manage") && <Link href="/merchant/stores" className="b-button-primary">前往门店管理</Link>}</div>
    </div></section>
  </div>;
  return <B2Workspace key={selected.id} shop={selected} shops={shops} canViewFeedback={hasMerchantPermission(context, "store.view")}
    initialFeedbackId={query.feedback} initialTaskId={query.task}
    initialMode={query.mode === "rehearsal" ? "rehearsal" : "feedback"} />;
}
