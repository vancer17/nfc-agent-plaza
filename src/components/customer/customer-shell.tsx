import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft, MapPin, Store } from "lucide-react";
import styles from "./customer-shell.module.css";

interface CustomerShellProps {
  shopName: string;
  homeHref: string;
  pointLabel?: string;
  title?: string;
  children: ReactNode;
  wide?: boolean;
  storefront?: boolean;
}

/** 顾客页面共用门店品牌和返回入口，不依赖工作台选店状态。 */
export function CustomerShell({ shopName, homeHref, pointLabel, title, children, wide = false, storefront = false }: CustomerShellProps) {
  return <div className={`b-site ${styles.shell} ${wide ? styles.wide : ""}`}>
    {!storefront && <header className={styles.header}>
      <div className={styles.headerInner}>
        <Link href={homeHref} className={styles.brand} aria-label={shopName + " · 门店首页"}>
          <span className={styles.brandIcon}><Store size={19} aria-hidden="true" /></span>
          <span className={styles.brandName}>{shopName}</span>
        </Link>
        {title ? <Link href={homeHref} className={styles.back}><ArrowLeft size={16} aria-hidden="true" />返回本店</Link>
          : <span className={styles.welcome}>欢迎到店</span>}
      </div>
    </header>}
    <main className={styles.main}>
      {(title || pointLabel) && <div className={styles.pageHeading}>
        {title && <h1>{title}</h1>}
        {pointLabel && <p><MapPin size={14} aria-hidden="true" />{pointLabel}</p>}
      </div>}
      {children}
    </main>
  </div>;
}

export function CustomerNotice({ title, children, homeHref }: { title: string; children?: ReactNode; homeHref?: string }) {
  return <section className={styles.notice} aria-label={title}>
    <span className={styles.noticeIcon}><Store size={26} aria-hidden="true" /></span>
    <h2>{title}</h2>
    {children && <div className={styles.noticeText}>{children}</div>}
    {homeHref && <Link href={homeHref} className={styles.noticeLink}><ArrowLeft size={15} aria-hidden="true" />查看门店首页</Link>}
  </section>;
}
