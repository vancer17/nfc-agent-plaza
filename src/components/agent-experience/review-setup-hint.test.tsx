/** 在工作台和公开入口验证真实点位归属、平台可用性及配置后的返回行为。 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { ReviewTarget } from "@/domain/a1/schema";
import type { ShopConfig } from "@/domain/shops";
import CustomerStores from "@/app/(workspace)/agents/experience-assistant/page";
import StoreExperience from "@/app/s/[storeId]/experience/page";
import PointExperience from "@/app/t/[cardId]/experience/page";
import { reviewReady } from "../../../test/fixtures/review";

const state = vi.hoisted(/** 模拟已登录经营者的门店清单及刷新请求。 */ () => ({
  shops: [] as ShopConfig[], router: { refresh: vi.fn() },
}));
vi.mock("next/headers", /** 不依赖真实请求。 */ () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", /** 在两家门店间模拟工作台入口和返回操作。 */ () => ({
  useRouter: () => state.router,
  usePathname: () => "/agents/experience-assistant",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/server/merchant-context", /** 工作台通过归属校验读取经营者。 */ () => ({ getSessionInfo: vi.fn() }));
vi.mock("@/server/auth/page", /** 当前经营者已登录。 */ () => ({ requireWorkspace: () => ({ owner: "owner" }) }));
vi.mock("@/server/customer-site", /** 仅验证顾客页面正文。 */ () => ({ customerPageMetadata: vi.fn() }));
vi.mock("@/server/shops/store", /** 只返回模拟的已授权门店，不访问真实存储。 */ () => ({
  listOwnedShops: () => state.shops,
  listPublicShops: () => state.shops,
  getShopByCard: () => state.shops[1],
}));
vi.mock("@/server/shops/customer-entry", /** 同一门店的线上入口。 */ () => ({
  getStorefrontShop: () => state.shops[1],
  getShopStorefrontEntry: () => ({ shop: state.shops[1], card: { ...state.shops[1].cards[0], pointType: "online" } }),
}));
vi.mock("@/lib/store-visit", /** 不实际记录访问或评分。 */ () => ({
  recordTapOnce: vi.fn().mockResolvedValue(undefined), noteTaskScreen: vi.fn(), startRating: vi.fn(),
}));

const valid: ReviewTarget = { id: "good", platform: "custom", displayName: "示例平台", webUrl: "https://example.org/shop" };
const invalid: ReviewTarget = { id: "bad", platform: "old", displayName: "旧平台", webUrl: "http://example.org/expired" };

/** 每家门店只包含一个有效实体点位，模拟平台数量与可见数量可能不同。 */
function store(id: string, cardId: string, reviewTargets: ReviewTarget[]): ShopConfig {
  return reviewReady({
    merchant: { id, name: id, category: "other", categoryLabel: "其他", description: "", address: "", businessHours: "", reviewTargets },
    cards: [{ merchantId: id, cardId, pointId: "door", pointType: "entrance", pointLabel: "门店入口" }],
    enabledApps: ["a1"], status: "active", facts: [], items: [], photos: [], a2SamplePack: null, version: 1,
  });
}

beforeEach(/** 经营总览筛选第一家店，实际点位在第二家。 */ (): void => {
  state.router.refresh.mockClear();
  state.shops = [store("first", "ABC123", [valid]), store("second", "XYZ123", [])];
});

/** 使用工作台的真实选店逻辑，保留原有的总览筛选参数。 */
function workspace(): ReturnType<typeof CustomerStores> {
  return CustomerStores({ searchParams: Promise.resolve({ from: "workspace", shop: "first", card: "xyz123" }) });
}

it("配置实际点位所属门店，返回后仅刷新一次且保留未提交反馈", /** 不因草稿页跳转丢失顾客输入。 */ async (): Promise<void> => {
  const view = render(await workspace());
  const bind = screen.getByRole("link", { name: "去绑定" });
  expect(bind).toHaveAttribute("href", "/merchant/stores/second#store-entries");
  expect(bind).toHaveAttribute("target", "_blank");
  expect(screen.getByRole("link", { name: "返回工作台" })).toHaveAttribute("href", "/merchant?shop=first");
  fireEvent.click(screen.getByRole("button", { name: "1 星" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "还在写反馈" } });
  fireEvent.focus(window);
  expect(state.router.refresh).not.toHaveBeenCalled();
  fireEvent.click(bind);
  fireEvent.focus(window);
  fireEvent(document, new Event("visibilitychange"));
  expect(state.router.refresh).toHaveBeenCalledTimes(1);
  state.shops[1] = store("second", "XYZ123", [valid]);
  view.rerender(await workspace());
  expect(screen.queryByRole("complementary", { name: "评价平台设置" })).toBeNull();
  expect(screen.getByRole("button", { name: "复制原文并打开示例平台" })).toBeVisible();
  expect(screen.getByRole("textbox")).toHaveValue("还在写反馈");
});

it("失效链接可修复，部分失效时仍展示有效入口", /** 不将失效链接或其保存值直接传入顾客组件。 */ async (): Promise<void> => {
  state.shops[1] = store("second", "XYZ123", [invalid]);
  const view = render(await workspace());
  expect(screen.getByText("评价平台链接无效")).toBeVisible();
  expect(screen.getByRole("link", { name: "去修复" })).toHaveAttribute("href", "/merchant/stores/second#store-entries");
  expect(screen.queryByRole("region", { name: "平台评价" })).toBeNull();
  state.shops[1] = store("second", "XYZ123", [invalid, valid]);
  view.rerender(await workspace());
  expect(screen.getByText("部分平台链接无效")).toBeVisible();
  expect(screen.getByRole("button", { name: "打开示例平台" })).toBeVisible();
  expect(screen.queryByText(/旧平台/)).toBeNull();
});

it("公开目录不显示经营者操作", /** 顾客只能进入公开点位。 */ async (): Promise<void> => {
  render(await CustomerStores({ searchParams: Promise.resolve({}) }));
  expect(screen.queryByRole("complementary", { name: "评价平台设置" })).toBeNull();
  expect(screen.getByRole("link", { name: /second/ })).toHaveAttribute("href", "/t/XYZ123/experience");
});

it("未绑定或全部失效的门店不在顾客页暴露配置操作", /** 顾客实体卡和线上入口均保留店内反馈。 */ async (): Promise<void> => {
  const view = render(await PointExperience({ params: Promise.resolve({ cardId: "XYZ123" }) }));
  expect(screen.queryByRole("complementary", { name: "评价平台设置" })).toBeNull();
  expect(screen.getByRole("button", { name: "1 星" })).toBeVisible();
  state.shops[1] = store("second", "XYZ123", [invalid]);
  view.rerender(await StoreExperience({ params: Promise.resolve({ storeId: "second" }) }));
  expect(screen.queryByRole("complementary", { name: "评价平台设置" })).toBeNull();
  expect(screen.getByRole("button", { name: "5 星" })).toBeVisible();
});
