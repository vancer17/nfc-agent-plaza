import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import MonitorPage from "@/app/(workspace)/merchant/monitor/page";
import { ShopScopeSelect } from "@/components/merchant-dashboard/shop-scope-select";
import { resolveShopScope } from "@/domain/shop-scope";
import { WorkspaceNavigation } from "./workspace-navigation";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

const route = vi.hoisted(() => ({ push: vi.fn(), shops: ["a", "b"] }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: route.push }),
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
  notFound: () => { throw new Error("not found"); },
}));
vi.mock("next/headers", () => ({ headers: () => new Headers({ cookie: document.cookie }) }));
vi.mock("@/server/shops/store", () => ({
  listOwnedShops: () => route.shops.map(id => ({ merchant: { id, name: "门店 " + id } })),
}));
vi.mock("@/components/merchant-monitor/monitor-console", () => ({
  MonitorConsole: ({ shopId }: { shopId?: string }) => <div>监控 {shopId ?? "所有门店"}</div>,
}));

const stores = [{ id: "a", name: "甲" }, { id: "b", name: "乙" }];
const monitor = (query: Parameters<typeof resolveShopScope>[0] = {}) => MonitorPage({ searchParams: Promise.resolve(query) });
afterEach(() => {
  document.cookie = "workspace_scope=;Path=/;Max-Age=0";
  window.history.replaceState(null, "", "/");
  route.push.mockClear();
  route.shops = ["a", "b"];
});

describe("工作台门店范围", () => {
  it("尚未登记时不渲染监控墙或切换器", async () => {
    route.shops = [];
    render(await monitor());
    expect(screen.getByRole("link", { name: "前往门店管理" })).toHaveAttribute("href", "/merchant/stores");
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("单店默认直达，仍可选择所有门店，切换时不带入单店资源", async () => {
    route.shops = ["b"];
    window.history.replaceState(null, "", "/merchant/monitor?shop=b&edit=tree&camera=door");
    render(<>{await monitor()}<ShopScopeSelect action="/merchant/monitor" shops={stores.slice(1)} selected="b" /></>);
    expect(screen.getByText("监控 b")).toBeVisible();
    fireEvent.change(screen.getByLabelText("门店范围"), { target: { value: "" } });
    expect(route.push).toHaveBeenCalledWith("/merchant/monitor?scope=all");
  });

  it("多店默认混合上墙，显式单店和所有门店分别覆盖上次选择", async () => {
    const view = render(await monitor());
    expect(screen.getByText("监控 所有门店")).toBeVisible();
    document.cookie = "workspace_scope=shop-b;Path=/";
    view.rerender(await monitor());
    expect(screen.getByText("监控 b")).toBeVisible();
    view.rerender(await monitor({ scope: "all" }));
    expect(screen.getByText("监控 所有门店")).toBeVisible();
    view.rerender(await monitor({ shop: "a" }));
    expect(screen.getByText("监控 a")).toBeVisible();
    route.shops = ["a", "c"];
    view.rerender(await monitor());
    expect(screen.getByText("监控 所有门店")).toBeVisible();
  });

  it("拒绝越权、重复及歧义地址", async () => {
    for (const query of [{ shop: "c" }, { shop: ["b", "b"] }, { scope: ["all", "all"] },
      { scope: "all", shop: "a" }, { scope: "b" }]) await expect(monitor(query)).rejects.toThrow("not found");
  });

  it("保留经营页范围，不向单店工具传递所有门店", () => {
    window.history.replaceState(null, "", "/merchant/reviews?shop=b&type=internal");
    const view = render(<WorkspaceNavigation />);
    expect(screen.getByRole("link", { name: "门店监控" })).toHaveAttribute("href", "/merchant/monitor?shop=b");
    expect(document.cookie).toContain("workspace_scope=shop-b");
    window.history.replaceState(null, "", "/merchant/monitor?scope=all");
    view.rerender(<WorkspaceNavigation />);
    expect(screen.getByRole("link", { name: "经营诊断" })).toHaveAttribute("href", "/agents/operation-diagnosis?scope=all");
    expect(screen.getByRole("link", { name: "顾客反馈" })).toHaveAttribute("href", "/merchant/reviews?scope=all");
    expect(screen.getByRole("link", { name: "评价回复" })).toHaveAttribute("href", "/agents/review-reply");
    expect(document.cookie).toContain("workspace_scope=all");
  });
});
