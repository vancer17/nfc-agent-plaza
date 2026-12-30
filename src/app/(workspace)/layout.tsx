/** Agent 演示与经营管理共享的工作台布局，顾客碰卡路由独立渲染。 */
import { factoryConfigured } from "@/config/factory-baserow";
import { headers } from "next/headers";
import { getSessionInfo } from "@/server/merchant-context";
import type { ReactNode } from "react";
import { TopNavigation } from "@/components/merchant-shell/top-navigation";
import { WorkspaceNavigation } from "@/components/merchant-shell/workspace-navigation";

/** 展示桌面侧栏和当前业务页面。 */
export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  const { user } = getSessionInfo(await headers());
  // 旧顾客目录与匿名剪辑链接仍可用，游客页面不展示经营导航。
  if (!user) return <div className="b-site"><TopNavigation user={null} /><main>{children}</main></div>;
  const factory = factoryConfigured();
  return (
    <div className="b-site">
      <TopNavigation workspace user={user} factory={factory} />
      <div className="b-workspace-frame">
        <aside className="b-workspace-rail"><WorkspaceNavigation factory={factory} /></aside>
        <main className="b-workspace-content">{children}</main>
      </div>
    </div>
  );
}
