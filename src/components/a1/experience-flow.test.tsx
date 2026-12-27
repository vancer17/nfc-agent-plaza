/** 以顾客身份验证全店标签、项目专属标签和缺少可用选项时的评价路径。 */
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ShopConfig } from "@/domain/shops";
import { ExperienceFlow } from "./experience-flow";

const shop: ShopConfig = {
  merchant: {
    id: "demo", name: "门店", category: "other", categoryLabel: "其他",
    address: "", description: "", businessHours: "", reviewTargets: [],
  },
  status: "active", enabledApps: ["a1"], a2SamplePack: null, version: 1, photos: [],
  cards: [{ merchantId: "demo", pointId: "door", pointLabel: "入口", pointType: "entrance", cardId: "ABC123" }],
  items: [
    { merchantId: "demo", id: "a", name: "护理", type: "service", description: "" },
    { merchantId: "demo", id: "b", name: "剪发", type: "service", description: "" },
  ],
  facts: [
    { id: "a1", itemId: "a", enabled: true, label: "细致", dimension: "" },
    { id: "b1", itemId: "b", enabled: false, label: "高效", dimension: "" },
  ],
};

/** 隔离访问记录请求，评价选择沿用真实状态机。 */
beforeEach((): void => { vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response())); });
/** 清理访问记录替身。 */
afterEach((): void => { vi.unstubAllGlobals(); });

/** 打开指定门店的高分评价步骤。 */
function start(facts: ShopConfig["facts"]): void {
  render(<ExperienceFlow card={shop.cards[0]} shop={{ ...shop, facts }} />);
  fireEvent.click(screen.getByRole("button", { name: "4 星" }));
}

/** 仅专属标签场景须先选项目，且不会展示无法评价的项目。 */
it("仅展示有可选标签的项目，取消选择后回到项目选择", (): void => {
  start(shop.facts);
  expect(screen.getByText(/请先选择一个项目/)).toBeVisible();
  expect(screen.queryByText(/至少 1 个/)).toBeNull();
  expect(screen.queryByRole("button", { name: /剪发/ })).toBeNull();
  const item = screen.getByRole("button", { name: /护理/ });
  fireEvent.click(item);
  fireEvent.click(screen.getByRole("button", { name: "细致" }));
  expect(screen.getByRole("button", { name: "生成评论草稿" })).toBeEnabled();
  fireEvent.click(item);
  expect(screen.queryByRole("button", { name: "生成评论草稿" })).toBeNull();
});

/** 全店标签允许顾客直接选择或与项目专属标签同时使用。 */
it("全店可评时可跳过项目，选择项目后同名标签只出现一次", (): void => {
  start([...shop.facts, { id: "g", itemId: null, enabled: true, label: "细致", dimension: "" }]);
  fireEvent.click(screen.getByRole("button", { name: "细致" }));
  expect(screen.getByRole("button", { name: "生成评论草稿" })).toBeEnabled();
  expect(screen.getByRole("button", { name: /剪发/ })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /护理/ }));
  expect(screen.getAllByRole("button", { name: "细致" })).toHaveLength(1);
});

/** 失效配置只提供返回操作。 */
it("无任何标签时不要求顾客勾选", (): void => {
  start([]);
  expect(screen.getByRole("status")).toHaveTextContent("暂无可选");
  fireEvent.click(screen.getByRole("button", { name: "返回修改评分" }));
  expect(screen.getByRole("button", { name: "4 星" })).toBeVisible();
});

/** 顾客选项目时展示所属项目指定图，标记失效时与门店主页同样回退。 */
it("项目选择优先显示指定主图，主图隐藏后恢复首张公开照片", (): void => {
  const first: ShopConfig["photos"][number] = {
    id: "first", itemId: "a", caption: "首图", category: "item", cover: false, visible: true,
    uploadedAt: "2026-01-01T12:00:00Z", takenOn: "",
  };
  const main: ShopConfig["photos"][number] = {
    ...first, id: "chosen", caption: "指定图", coverView: { fit: "cover", x: .25, y: 1, zoom: 2 },
  };
  const next = { ...shop, items: [{ ...shop.items[0], mainPhotoId: main.id }], photos: [first, main] };
  const { rerender } = render(<ExperienceFlow card={shop.cards[0]} shop={next} />);
  fireEvent.click(screen.getByRole("button", { name: "4 星" }));
  const thumbnail = screen.getByRole("img", { name: "指定图" });
  expect(thumbnail).toHaveAttribute("src", "/api/shop-photos/demo/chosen?size=thumb");
  expect(thumbnail).toHaveStyle({ objectFit: "cover", objectPosition: "25% 100%", transform: "scale(2)" });
  rerender(<ExperienceFlow card={shop.cards[0]} shop={{ ...next, photos: [first, { ...main, visible: false }] }} />);
  expect(screen.queryByRole("img", { name: "指定图" })).toBeNull();
  expect(screen.getByRole("img", { name: "首图" })).toHaveAttribute("src", "/api/shop-photos/demo/first?size=thumb");
});

it("评价服务未配置时保留原话与选项，并在原页面提供明确反馈", /** 请求失败不能清空可继续编辑的内容。 */ async (): Promise<void> => {
  start(shop.facts);
  fireEvent.click(screen.getByRole("button", {name:/护理/}));
  fireEvent.click(screen.getByRole("button", {name:"细致"}));
  fireEvent.change(screen.getByRole("textbox"), {target:{value:"体验细致"}});
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
    code:"model_not_configured", error:"评价生成暂未开通，请联系门店。",
  }, {status:503})));
  fireEvent.click(screen.getByRole("button", {name:"生成评论草稿"}));
  expect(await screen.findByRole("alert")).toHaveTextContent("暂未开通");
  expect(screen.getByRole("textbox")).toHaveValue("体验细致");
  expect(screen.getByRole("button",{name:"重新生成"})).toBeEnabled();
});
