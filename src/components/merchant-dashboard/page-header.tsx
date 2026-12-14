/** 经营页面标题及当前门店范围。 */
import type { ReactNode } from "react";
import styles from "./dashboard.module.css";

/** 桌面端在标题右侧筛选，窄屏允许筛选框换行。 */
export function MerchantPageHeader({ title, children }: { title: string; children?: ReactNode }) {
  return <header className={styles.pageHead}><h1>{title}</h1>{children}</header>;
}
