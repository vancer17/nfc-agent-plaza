/** 工作台导航的路由与首屏加载测试，验证切换 Agent 时保留经营范围。 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AgentCard } from "@/components/agent-market/agent-card";
import { AGENT_CATALOG } from "@/domain/agent-catalog";
import { TopNavigation } from "./top-navigation";
import { WorkspaceNavigation } from "./workspace-navigation";

const route = vi.hoisted(
  /** 记录当前路由，允许测试暂停查询参数的解析。 */
  () => ({ pathname: "/", search: "", pending: false }),
);
vi.mock("next/navigation", () => ({
  usePathname: () => route.pathname,
  /** 模拟首屏流式渲染期间尚未解析的筛选参数。 */
  useSearchParams: (): URLSearchParams => {
    if (route.pending) throw Promise.withResolvers<void>().promise;
    return new URLSearchParams(route.search);
  },
}));

describe("商家工作台入口", () => {
  it("首屏路由未就绪时不暴露无门店筛选的入口，解析后指向原经营范围",
    /** 验证浏览器快速点击侧栏和顶栏时只能使用带当前筛选的链接。 */
    (): void => {
      Object.assign(route, { pathname: "/merchant", search: "shop=shop-one", pending: true });
      try {
        const { rerender } = render(<><WorkspaceNavigation overviewOnly /><WorkspaceNavigation /></>);
        expect(screen.queryByRole("link")).not.toBeInTheDocument();
        route.pending = false;
        rerender(<><WorkspaceNavigation overviewOnly /><WorkspaceNavigation /></>);
        expect(screen.getByRole("link", { name: "工作台" })).toHaveAttribute("href", "/merchant?shop=shop-one");
        expect(screen.getByRole("link", { name: "碰卡出片" })).toHaveAttribute("href", "/agents/tap-video?shop=shop-one");
        expect(screen.getByRole("link", { name: "碰入会" })).toHaveAttribute("href", "/agents/tap-member?shop=shop-one");
      } finally {
        route.pending = false;
      }
    });

  it("广场评价按钮进入工作台，仍保留原公开目录地址", () => {
    const review = AGENT_CATALOG.find(agent => agent.id === "a1")!;
    const view = render(<AgentCard agent={review} guest={false} />);
    expect(screen.getByRole("link", { name: "打开应用" })).toHaveAttribute("href", "/agents/experience-assistant?from=workspace");
    view.rerender(<AgentCard agent={review} guest />);
    expect(screen.getByRole("link", { name: "打开应用" })).toHaveAttribute("href", "/agents/experience-assistant");
  });

  it.each([
    ["/merchant/stores/shop-one/experience/point/TABLE1/video", "shop=other", "/merchant?shop=shop-one"],
    ["/merchant/stores/shop-one", "q=keyword", "/merchant?shop=shop-one"],
    ["/merchant/monitor", "shop=shop-one", "/merchant?shop=shop-one"],
    ["/merchant/reviews", "shop=shop-one&type=internal", "/merchant?shop=shop-one"],
    ["/agents/experience-assistant", "from=workspace&shop=shop-one&card=TABLE1", "/merchant?shop=shop-one"],
    ["/agents/tap-member", "shop=shop-one&card=TABLE1", "/merchant?shop=shop-one"],
    ["/agents/tap-video", "shop=shop-one&card=TABLE1&job=29", "/merchant?shop=shop-one"],
    ["/agents/content-workspace/projects/29", "origin=workspace-a2&card=TABLE1&shop=shop-one", "/merchant?shop=shop-one"],
    ["/agents/content-workspace", "from=workspace-a2&returnCard=TABLE1&shop=shop-one", "/merchant?shop=shop-one"],
    ["/agents/content-workspace", "shop=shop-one&card=TABLE1", "/merchant"],
    ["/agents/experience-assistant", "shop=shop-one", "/merchant"],
    ["/agents/tap-video", "shop=shop-one&shop=other", "/merchant"],
    ["/agents/tap-member", "shop=//other.example&returnUrl=https://other.example/", "/merchant"],
  ])("顶栏与侧栏只恢复当前门店筛选 %s?%s", (pathname, search, expected) => {
    Object.assign(route, { pathname, search });
    render(<><TopNavigation workspace /><WorkspaceNavigation /></>);
    expect(screen.getByRole("link", { name: "工作台" })).toHaveAttribute("href", expected);
    expect(screen.getByRole("link", { name: "经营总览" })).toHaveAttribute("href", expected);
    expect(screen.getByRole("link", { name: "返回 AI 超市首页" })).toHaveAttribute("href", "/");
  });
});
