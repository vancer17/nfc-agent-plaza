/** AI 超市顶部品牌栏。首页提供工作台入口，工作台内的栏目归入侧栏或手机抽屉。 */
import Link from "next/link";
import { Bot, PanelsTopLeft } from "lucide-react";
import { AccountMenu } from "@/components/auth/account-menu";
import type { AccountUser } from "@/components/auth/session";
import styles from "@/components/auth/account-menu.module.css";
import { MERCHANT_ROUTES } from "./navigation-items";
import { WorkspaceDrawer, WorkspaceNavigation } from "./workspace-navigation";

export function PlazaBrand() {
  return <Link href="/" className="b-brand" aria-label="返回 AI 超市首页">
    <span className="b-brand-mark"><Bot aria-hidden="true" className="size-5" /></span>
    <span><strong>AI 超市</strong><small>Agent Plaza</small></span>
  </Link>;
}

/** 渲染首页或工作台的同品牌顶栏。 */
export function TopNavigation({ workspace = false, user, factory }: { factory?: boolean; workspace?: boolean; user?: AccountUser | null }) {
  return (
    <header className={styles.bar + (workspace ? " b-topbar b-workspace-topbar" : " b-topbar")}>
      <div className="b-topbar-inner">
        {workspace && <WorkspaceDrawer factory={factory} />}
        <PlazaBrand />
        {workspace && <WorkspaceNavigation overviewOnly />}
        <nav aria-label="主导航" className={styles.actions}>
          {!workspace && <Link className="b-workspace-entry" href={MERCHANT_ROUTES.OVERVIEW}>
            <PanelsTopLeft size={16} aria-hidden="true" />工作台
          </Link>}
          <AccountMenu user={user} />
        </nav>
      </div>
    </header>
  );
}
