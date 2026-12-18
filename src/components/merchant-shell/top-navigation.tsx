/** AI 超市顶部品牌栏。首页提供工作台入口，工作台内的栏目归入侧栏或手机抽屉。 */
import type { JSX } from "react";
import Link from "next/link";
import { AccountMenu } from "@/components/account/account-menu";
import { Bot, PanelsTopLeft } from "lucide-react";
import { MERCHANT_ROUTES, type AccountSummary } from "./navigation-items";
import { WorkspaceDrawer, WorkspaceNavigation } from "./workspace-navigation";

/** 渲染首页或工作台的同品牌顶栏。 */
export function TopNavigation({ workspace = false, account }: { workspace?: boolean; account?: AccountSummary }): JSX.Element {
  return (
    <header className={workspace ? "b-topbar b-workspace-topbar" : "b-topbar"}>
      <div className="b-topbar-inner">
        {workspace && <WorkspaceDrawer account={account} />}
        <Link href="/" className="b-brand" aria-label="返回 AI 超市首页">
          <span className="b-brand-mark"><Bot aria-hidden="true" className="size-5" /></span>
          <span><strong>AI 超市</strong><small>Agent Plaza</small></span>
        </Link>
        {workspace ? (
          <WorkspaceNavigation account={account} overviewOnly />
        ) : (
          <nav aria-label="主导航" className="ml-auto">
            <Link className="b-workspace-entry" href={MERCHANT_ROUTES.OVERVIEW}>
              <PanelsTopLeft size={16} aria-hidden="true" />工作台
            </Link>
          </nav>
        )}
        {account && <AccountMenu account={account} />}
      </div>
    </header>
  );
}
