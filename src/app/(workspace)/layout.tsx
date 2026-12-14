/** Agent 演示与经营管理共享的工作台布局，顾客碰卡路由独立渲染。 */
import type { ReactNode } from "react";
import { TopNavigation } from "@/components/merchant-shell/top-navigation";
import { WorkspaceNavigation } from "@/components/merchant-shell/workspace-navigation";

/** 展示桌面侧栏和当前业务页面。 */
export default function WorkspaceLayout({ children }: { children: ReactNode }) {
  return (
    <div className="b-site">
      <TopNavigation workspace />
      <div className="b-workspace-frame">
        <aside className="b-workspace-rail"><WorkspaceNavigation /></aside>
        <main className="b-workspace-content">{children}</main>
      </div>
    </div>
  );
}
