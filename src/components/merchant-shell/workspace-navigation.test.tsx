/** 工作台导航的路由与首屏加载测试，验证切换 Agent 时保留经营范围。 */
import { act, render, screen, waitFor } from "@testing-library/react";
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
  it("待审核角标跟随当前门店切换，只在非零时展示，审核后及时更新",
    /** 断言晚到的旧请求不会覆盖后来选中的门店。 */
    async (): Promise<void> => {
      const old = Promise.withResolvers<Response>();
      const request = vi.fn()
        .mockReturnValueOnce(old.promise)
        .mockResolvedValueOnce(Response.json({ count: 2 }))
        .mockResolvedValueOnce(Response.json({ count: 0 }));
      vi.stubGlobal("fetch", request);
      try {
        Object.assign(route, { pathname: "/merchant/reviews", search: "shop=first" });
        const view = render(<WorkspaceNavigation />);
        expect(request.mock.calls[0][0]).toBe("/api/b2/pending-count?shop=first");
        route.search = "shop=second";
        view.rerender(<WorkspaceNavigation />);
        expect(await screen.findByRole("status", { name: "2 条回复待审核" })).toHaveTextContent("2");
        expect(request.mock.calls[1][0]).toBe("/api/b2/pending-count?shop=second");
        await act(/** 旧范围返回数据应被忽略。 */ async (): Promise<void> => {
          old.resolve(Response.json({ count: 9 }));
          await old.promise;
        });
        expect(screen.getByRole("status")).toHaveTextContent("2");
        window.dispatchEvent(new Event("b2:tasks-changed"));
        await waitFor(/** 审核完毕后清空角标。 */ (): void => {
          expect(screen.queryByRole("status")).not.toBeInTheDocument();
        });
      } finally { vi.unstubAllGlobals(); }
    });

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

it("仅配置了工厂的站点显示入口，单店和所有门店的筛选都可沿用", /** 核验工作台侧栏与其他业务共存。 */ (): void => {
  Object.assign(route, { pathname: "/merchant", search: "shop=shop-one", pending:false });
  const view = render(<WorkspaceNavigation />);
  expect(screen.queryByRole("link", { name:"AI 应用工厂" })).toBeNull();
  view.rerender(<WorkspaceNavigation factory />);
  expect(screen.getByRole("link", { name:"AI 应用工厂" })).toHaveAttribute("href", "/agents/app-factory?shop=shop-one");
  Object.assign(route, { pathname: "/agents/app-factory", search: "scope=all" });
  view.rerender(<WorkspaceNavigation factory />);
  expect(screen.getByRole("link", { name:"经营诊断" })).toHaveAttribute("href", "/agents/operation-diagnosis?scope=all");
  expect(screen.getByRole("link", { name:"AI 应用工厂" })).toHaveAttribute("aria-current", "page");
});
