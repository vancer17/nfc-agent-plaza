/** Agent 演示与经营管理共享的工作台布局，顾客碰卡路由独立渲染。 */
import { headers } from "next/headers";
import { getServerRuntimeConfig } from "@/config/runtime";
import { getSessionInfo } from "@/server/merchant-context";
import type { ReactNode } from "react";
import { TopNavigation } from "@/components/merchant-shell/top-navigation";
import { WorkspaceNavigation } from "@/components/merchant-shell/workspace-navigation";

/** 展示桌面侧栏和当前业务页面。 */
export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  const requestHeaders = await headers();
  const { user } = getSessionInfo(requestHeaders);
  // 手机 HTTPS 入口仅开放顾客路由，避免导航引导访客访问未开放的工作台和登录页。
  const { macDemo, customerPublicOrigin } = getServerRuntimeConfig().identity;
  if (!user && macDemo && customerPublicOrigin === "https://" + requestHeaders.get("host")) {
    return <div className="b-site"><main>{children}</main></div>;
  }
  // 旧顾客目录与匿名剪辑链接仍可用，游客页面不展示经营导航。
  if (!user) return <div className="b-site"><TopNavigation user={null} /><main>{children}</main></div>;
  return (
    <div className="b-site">
      <TopNavigation workspace user={user} />
      <div className="b-workspace-frame">
        <aside className="b-workspace-rail"><WorkspaceNavigation /></aside>
        <main className="b-workspace-content">{children}</main>
      </div>
    </div>
  );
}
