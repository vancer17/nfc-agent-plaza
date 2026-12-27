/** 以顾客身份验证平台跳转、店内反馈和不同标签配置的选择路径。 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReviewTarget } from "@/domain/a1/schema";
import type { ShopConfig } from "@/domain/shops";
import { reviewPlatformLinks, reviewPlatformWebUrl } from "@/lib/review-platforms";
import * as visits from "@/lib/store-visit";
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

/** 使用解析后的门店信息，避免把旧配置误标为可直达写评价。 */
function target(platform: string, displayName: string, poiId: string): ReviewTarget {
  return {
    id: platform, platform, displayName, poiId,
    webUrl: reviewPlatformWebUrl(platform, poiId),
    ...reviewPlatformLinks(platform, poiId),
  };
}

const dianping = target("dianping", "大众点评", "sample01");
const douyin = target("douyin", "抖音", "1209");

/** 模拟店铺已绑定指定平台的顾客页。 */
function showPlatforms(...reviewTargets: ReviewTarget[]): void {
  render(<ExperienceFlow customer card={shop.cards[0]} shop={{ ...shop, merchant: { ...shop.merchant, reviewTargets } }} />);
}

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
  expect(screen.getByRole("button", { name: "AI 整理反馈" })).toBeEnabled();
  fireEvent.click(item);
  expect(screen.queryByRole("button", { name: "AI 整理反馈" })).toBeNull();
});

/** 全店标签允许顾客直接选择或与项目专属标签同时使用。 */
it("全店可评时可跳过项目，选择项目后同名标签只出现一次", (): void => {
  start([...shop.facts, { id: "g", itemId: null, enabled: true, label: "细致", dimension: "" }]);
  fireEvent.click(screen.getByRole("button", { name: "细致" }));
  expect(screen.getByRole("button", { name: "AI 整理反馈" })).toBeEnabled();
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
  fireEvent.click(screen.getByRole("button", {name:"AI 整理反馈"}));
  expect(await screen.findByRole("alert")).toHaveTextContent("暂未开通");
  expect(screen.getByRole("textbox")).toHaveValue("体验细致");
  expect(screen.getByRole("button",{name:"重新生成"})).toBeEnabled();
});

it("无平台时隐藏整块入口", /** 未绑定平台不展示空操作或占位文案。 */ (): void => {
  showPlatforms();
  expect(screen.queryByRole("region", { name: "平台评价" })).toBeNull();
  expect(screen.getByRole("button", { name: "1 星" })).toBeVisible();
});

it("单平台在评分前直接可用，所有评分都能继续打开", /** 跳转不会提交评分或生成反馈。 */ (): void => {
  const note = vi.spyOn(visits, "noteReviewLaunch").mockImplementation(vi.fn());
  const save = vi.spyOn(visits, "sendVisit").mockResolvedValue();
  const rating = vi.spyOn(visits, "startRating");
  showPlatforms(dianping);
  const entry = screen.getByRole("button", { name: "去大众点评写评价" });
  fireEvent.click(entry);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("img", { name: "大众点评 App 直链二维码" })).toBeVisible();
  expect(note).toHaveBeenCalledExactlyOnceWith(shop.cards[0].cardId, "dianping");
  expect(rating).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  for (const stars of [1, 2, 3, 4, 5]) {
    fireEvent.click(screen.getByRole("button", { name: stars + " 星" }));
    expect(entry).toBeVisible();
    expect(entry).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "返回修改评分" }));
  }
  expect(note).toHaveBeenCalledTimes(1);
  expect(save).not.toHaveBeenCalled();
});

it("多平台按实际落点命名，关闭后恢复焦点和原有反馈", /** 面板可在低分私密反馈期间打开。 */ async (): Promise<void> => {
  const dialog = HTMLDialogElement.prototype;
  const { showModal, close } = dialog;
  dialog.showModal = /** 模拟原生弹窗打开。 */ function (): void { this.open = true; };
  dialog.close = /** 模拟原生弹窗关闭。 */ function (): void { this.open = false; };
  try {
    const note = vi.spyOn(visits, "noteReviewLaunch").mockImplementation(vi.fn());
    showPlatforms(dianping, douyin, { id: "old", platform: "old", displayName: "旧平台", webUrl: "https://example.com/shop" });
    fireEvent.click(screen.getByRole("button", { name: "1 星" }));
    const input = screen.getByRole("textbox", { name: /具体反馈/ });
    fireEvent.change(input, { target: { value: "排队时间有点长" } });
    const trigger = screen.getByRole("button", { name: "选择评价平台" });
    fireEvent.click(trigger);
    const sheet = within(screen.getByRole("dialog", { name: "选择评价平台" }));
    expect(sheet.getByRole("button", { name: "去大众点评写评价" })).toBeVisible();
    expect(sheet.getByRole("button", { name: "打开旧平台" })).toBeVisible();
    expect(note).not.toHaveBeenCalled();
    fireEvent.click(sheet.getByRole("button", { name: "打开抖音门店" }));
    expect(sheet.getByRole("link", { name: "打开网页版" })).toHaveAttribute("href", douyin.webUrl);
    expect(note).toHaveBeenCalledExactlyOnceWith(shop.cards[0].cardId, "douyin");
    fireEvent.click(sheet.getByRole("button", { name: "关闭平台选择" }));
    await waitFor(/** 浏览器后退事件异步关闭面板。 */ (): void => { expect(screen.queryByRole("dialog")).toBeNull(); });
    expect(trigger).toHaveFocus();
    expect(input).toHaveValue("排队时间有点长");
  } finally {
    Object.assign(dialog, { showModal, close });
  }
});

it("低分反馈直接送达商家，提交后仍可进入平台", /** 低分不调用 AI，也不向平台传递顾客输入。 */ async (): Promise<void> => {
  const save = vi.spyOn(visits, "sendVisit").mockResolvedValue();
  showPlatforms(douyin);
  fireEvent.click(screen.getByRole("button", { name: "2 星" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "希望增加收银人员" } });
  fireEvent.click(screen.getByRole("button", { name: "发送给商家" }));
  expect(await screen.findByRole("heading", { name: "反馈已送达" })).toBeVisible();
  expect(save).toHaveBeenCalledExactlyOnceWith(shop.cards[0].cardId, {
    score: 2, itemId: null, tagIds: [], text: "希望增加收银人员",
  });
  expect(fetch).not.toHaveBeenCalledWith("/api/generate", expect.anything());
  expect(screen.getByRole("button", { name: "打开抖音门店" })).toBeEnabled();
});

it("AI 整理后仅向商家提交最终文本，保存失败仍可编辑重试", /** 独立平台入口不接收草稿或确认结果。 */ async (): Promise<void> => {
  const save = vi.spyOn(visits, "sendVisit").mockRejectedValueOnce(new Error("请稍后重试")).mockResolvedValue();
  const note = vi.spyOn(visits, "noteReviewLaunch").mockImplementation(vi.fn());
  showPlatforms(dianping);
  fireEvent.click(screen.getByRole("button", { name: "4 星" }));
  fireEvent.click(screen.getByRole("button", { name: /护理/ }));
  fireEvent.click(screen.getByRole("button", { name: "细致" }));
  vi.stubGlobal("fetch", vi.fn(/** 以请求编号模拟真实的 AI 整理响应。 */ async (url: string, init: RequestInit): Promise<Response> => {
    if (url !== "/api/generate") return new Response();
    return Response.json({
      requestId: JSON.parse(String(init.body)).requestId,
      kind: "review_draft", text: "护理很细致。", sourceItemId: "a", sourceTagIds: ["a1"], style: "natural", fallback: false,
    });
  }));
  fireEvent.click(screen.getByRole("button", { name: "AI 整理反馈" }));
  const editor = await screen.findByRole("textbox", { name: "可编辑反馈草稿" });
  const text = "护理过程细致。";
  fireEvent.change(editor, { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "去大众点评写评价" }));
  expect(screen.getByRole("link", { name: "打开网页版" })).toHaveAttribute("href", dianping.webUrl);
  expect(note).toHaveBeenCalledExactlyOnceWith(shop.cards[0].cardId, "dianping");
  expect(save).not.toHaveBeenCalled();
  const submit = screen.getByRole("button", { name: "确认发送给商家" });
  fireEvent.click(submit);
  expect(await screen.findByRole("alert")).toHaveTextContent("请稍后重试");
  expect(editor).toHaveValue(text);
  fireEvent.click(submit);
  expect(await screen.findByRole("heading", { name: "反馈已送达" })).toBeVisible();
  expect(save).toHaveBeenLastCalledWith(shop.cards[0].cardId, { score: 4, itemId: "a", tagIds: ["a1"], text }, expect.any(String));
  expect(screen.queryByRole("button", { name: /复制/ })).toBeNull();
  expect(screen.getByRole("button", { name: "去大众点评写评价" })).toBeEnabled();
  fireEvent.click(screen.getByText("查看反馈内容"));
  expect(screen.getByText(text)).toBeVisible();
});
