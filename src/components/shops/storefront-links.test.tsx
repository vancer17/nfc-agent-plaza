import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ShopConfig } from "@/domain/shops";
import { copyText } from "@/lib/clipboard";
import { EntryEditor } from "./entry-editor";
import { StorefrontLinks } from "./storefront-links";

vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn().mockResolvedValue(true) }));
afterEach(() => vi.unstubAllGlobals());

const saved: ShopConfig = {
  merchant: { id: "shop-one", name: "门店名称", category: "restaurant", categoryLabel: "餐饮",
    address: "", description: "", businessHours: "", reviewTargets: [] },
  status: "active", enabledApps: ["a1", "a2", "a3"], a2SamplePack: null, version: 1, items: [], facts: [], photos: [],
  cards: [{ cardId: "TABLE1", pointId: "table-1", merchantId: "shop-one", pointType: "table", pointLabel: "一号桌" }],
};

describe("管理页分开工作台体验与真实顾客分享", () => {
  it("工作台入口同窗打开，分享、复制与二维码只使用接口返回的公开地址", async () => {
    const url = "https://customer.example/s/shop-one";
    const qrUrl = "/api/stores/shop-one/qr";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ url, qrUrl })));
    render(<StorefrontLinks shop={saved} dirty />);
    const home = within(screen.getByRole("region", { name: "顾客主页" }));
    const experience = home.getByRole("link", { name: "在工作台体验" });
    expect(experience).toHaveAttribute("href", "/merchant/stores/shop-one/experience");
    expect(experience).not.toHaveAttribute("target");
    expect(home.getByText(/预览门店首页/)).toBeVisible();
    const publicLink = await home.findByRole("link", { name: "以顾客身份打开 · 新窗口" });
    expect(publicLink).toHaveAttribute("target", "_blank");
    expect(publicLink).toHaveAttribute("href", url);
    fireEvent.click(home.getByRole("button", { name: "复制链接" }));
    expect(await home.findByRole("status")).toHaveTextContent("顾客链接已复制");
    expect(copyText).toHaveBeenCalledWith(url);
    fireEvent.click(home.getByRole("button", { name: "手机扫码" }));
    expect(home.getByRole("img", { name: "顾客页面二维码" })).toHaveAttribute("src", qrUrl);
  });

  it("点位首页保留实体卡，选择应用后商家同窗打开且顾客分享同步更新", async () => {
    const cases = [
      ["", "门店首页", "/merchant/stores/shop-one/experience/point/TABLE1", ""],
      ["a1", "到店评价", "/agents/experience-assistant?from=workspace&shop=shop-one&card=TABLE1", "/experience"],
      ["a2", "碰卡出片", "/agents/tap-video?shop=shop-one&card=TABLE1", "/video"],
      ["a3", "碰入会", "/agents/tap-member?shop=shop-one&card=TABLE1", "/member"],
    ];
    const request = vi.fn();
    for (const [, , , path] of cases) request.mockResolvedValueOnce(Response.json({ url: "https://customer.example/t/TABLE1" + path }));
    vi.stubGlobal("fetch", request);
    render(<EntryEditor shop={saved} saved={saved} onChange={vi.fn()} />);
    const point = within(screen.getByRole("group", { name: "点位入口 · 一号桌" }));
    const select = point.getByLabelText("体验与分享入口");
    for (const [app, name, destination, path] of cases) {
      fireEvent.change(select, { target: { value: app } });
      expect(point.getByRole("link", { name: "在工作台体验" })).toHaveAttribute("href", destination);
      const link = await point.findByRole("link", { name: "以顾客身份打开" + name + " · 新窗口" });
      const suffix = app ? "?app=" + app : "";
      expect(request).toHaveBeenLastCalledWith("/api/stores/entry/TABLE1/share" + suffix, expect.anything());
      expect(link).toHaveAttribute("href", "https://customer.example/t/TABLE1" + path);
    }
  });

  it("分享接口不可用时仍可从工作台打开已发布门店", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "无法分享" }, { status: 503 })));
    render(<StorefrontLinks shop={saved} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("无法分享");
    expect(screen.getByRole("link")).toHaveAttribute("href", "/merchant/stores/shop-one/experience");
  });

  it.each(["draft", "paused"] as const)("%s 门店保留编辑，不暴露工作台体验和公开地址", status => {
    const shop = { ...saved, status };
    vi.stubGlobal("fetch", vi.fn());
    render(<><StorefrontLinks shop={shop} /><EntryEditor shop={shop} saved={shop} onChange={vi.fn()} /></>);
    expect(screen.queryByRole("link")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});
