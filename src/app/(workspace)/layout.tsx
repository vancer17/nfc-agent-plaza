/** Agent 演示与经营管理共享的工作台布局，顾客碰卡路由独立渲染。 */
import { ServiceProvider } from "@/components/federation/navigation-sync";
import { requireWorkspacePage } from "@/server/workspace-page";
import type { ReactNode } from "react";
import { TopNavigation } from "@/components/merchant-shell/top-navigation";
import { WorkspaceNavigation } from "@/components/merchant-shell/workspace-navigation";

/** 展示桌面侧栏和当前业务页面。 */
export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  const { account } = await requireWorkspacePage();
  // 侧栏只需功能点、用户名和终端编号，不向浏览器发送经营主体及完整授权资源。
  const navigation = account && {
    username: account.username, role: account.role, permissions: account.permissions, sessionId: account.sessionId,
  };
  const content = (
    <div className="b-site">
      <TopNavigation workspace account={navigation} />
      <div className="b-workspace-frame">
        <aside className="b-workspace-rail"><WorkspaceNavigation account={navigation} /></aside>
        <main className="b-workspace-content">{children}</main>
      </div>
    </div>
  );
  return account?.role === "admin" ? <ServiceProvider key={account.sessionId}>{content}</ServiceProvider> : content;
}
