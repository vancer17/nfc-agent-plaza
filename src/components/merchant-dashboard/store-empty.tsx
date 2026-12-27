/** 经营工作台的门店空态。入口配置随选中门店跳转，跨店时回到门店清单。 */
import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowRight, Store } from "lucide-react";
import { MERCHANT_ROUTES } from "@/components/merchant-shell/navigation-items";
import styles from "./dashboard.module.css";

/** 已有门店时保留当前面板，仅显示缺失内容和可执行的下一步。 */
export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return <div className={styles.empty}><strong>{title}</strong>{children}</div>;
}

/** 尚无可管理门店时，经营数据与监控使用同一登记入口。 */
export function NoStores({ children }: { children?: ReactNode }) {
  return <section className={styles.noStores}>
    <Store size={32} aria-hidden="true" />
    <h2>尚未登记门店</h2>
    {children ?? <Link className="b-button-primary" href={MERCHANT_ROUTES.STORES}>前往门店管理</Link>}
  </section>;
}

/** 引导经营者设置当前门店的顾客入口。多店汇总不代替用户选择目标门店。 */
export function ManageEntriesLink({ shopId, label }: { shopId?: string; label: string }) {
  const href = MERCHANT_ROUTES.STORES + (shopId ? "/" + encodeURIComponent(shopId) + "#store-entries" : "");
  return <Link href={href}>{shopId ? label : "前往门店管理"}<ArrowRight size={14} aria-hidden="true" /></Link>;
}
