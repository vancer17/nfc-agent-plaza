/** 以顾客身份验证平台跳转、店内反馈和不同标签配置的选择路径。 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReviewTarget } from "@/domain/a1/schema";
import type { ShopConfig } from "@/domain/shops";
import { reviewPlatformLinks, reviewPlatformWebUrl } from "@/lib/review-platforms";
import * as visits from "@/lib/store-visit";
import * as clipboard from "@/lib/clipboard";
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

/** 所有项目均可评价，选中项目后显示其专属标签。 */
it("保留无标签的项目，取消选择后清理专属标签", (): void => {
  start(shop.facts);
  expect(screen.getByRole("textbox", { name: "补充感受" })).toBeVisible();
  expect(screen.queryByText(/至少 1 个/)).toBeNull();
  expect(screen.getByRole("button", { name: /剪发/ })).toBeVisible();
  const item = screen.getByRole("button", { name: /护理/ });
  fireEvent.click(item);
  fireEvent.click(screen.getByRole("button", { name: "细致" }));
  expect(screen.getByRole("button", { name: "AI 帮我写评价" })).toBeEnabled();
  fireEvent.click(item);
  expect(screen.getByRole("button", { name: "AI 帮我写评价" })).toBeDisabled();
});

/** 全店标签允许顾客直接选择或与项目专属标签同时使用。 */
it("全店可评时可跳过项目，选择项目后同名标签只出现一次", (): void => {
  start([...shop.facts, { id: "g", itemId: null, enabled: true, label: "细致", dimension: "" }]);
  fireEvent.click(screen.getByRole("button", { name: "细致" }));
  expect(screen.getByRole("button", { name: "AI 帮我写评价" })).toBeEnabled();
  expect(screen.getByRole("button", { name: /剪发/ })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /护理/ }));
  expect(screen.getByRole("button", { name: "细致" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("button", { name: /剪发/ }));
  expect(screen.getByRole("button", { name: "细致" })).toHaveAttribute("aria-pressed", "true");
});

/** 无论标签是否配置，顾客都可直接输入自己的体验。 */
it("无任何标签时不要求顾客勾选", (): void => {
  start([]);
  const field = screen.getByRole("textbox", { name: "补充感受" });
  const text = "没等多久，体验不错。";
  fireEvent.change(field, { target: { value: text } });
  expect(screen.getByRole("button", { name: "仅发送给商家" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "AI 帮我写评价" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "3 星" }));
  expect(screen.getByRole("textbox", { name: "补充感受" })).toHaveValue(text);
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
  fireEvent.click(screen.getByRole("button", {name:"AI 帮我写评价"}));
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
    expect(screen.getByRole("button", { name: "去大众点评写评价" })).toBeEnabled();
    expect(screen.getByRole("textbox", { name: "补充感受" })).toBeVisible();
  }
  expect(note).toHaveBeenCalledTimes(1);
  expect(save).not.toHaveBeenCalled();
});

it("多平台按实际落点命名，关闭后恢复焦点和原有反馈", /** 顾客只复制原文，关闭后保留原有输入。 */ async (): Promise<void> => {
  const dialog = HTMLDialogElement.prototype;
  const { showModal, close } = dialog;
  dialog.showModal = /** 模拟原生弹窗打开。 */ function (): void { this.open = true; };
  dialog.close = /** 模拟原生弹窗关闭。 */ function (): void { this.open = false; };
  try {
    const note = vi.spyOn(visits, "noteReviewLaunch").mockImplementation(vi.fn());
    showPlatforms(dianping, douyin, { id: "old", platform: "old", displayName: "旧平台", webUrl: "https://example.com/shop" });
    fireEvent.click(screen.getByRole("button", { name: "1 星" }));
    const input = screen.getByRole("textbox", { name: "补充感受" });
    fireEvent.change(input, { target: { value: "排队时间有点长" } });
    const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue(true);
    const trigger = screen.getByRole("button", { name: "复制原文并前往评价平台" });
    fireEvent.click(trigger);
    const sheet = within(screen.getByRole("dialog", { name: "选择评价平台" }));
    expect(sheet.getByRole("button", { name: "复制原文并去大众点评写评价" })).toBeVisible();
    expect(sheet.getByRole("button", { name: "复制原文并打开旧平台" })).toBeVisible();
    expect(note).not.toHaveBeenCalled();
    fireEvent.click(sheet.getByRole("button", { name: "复制原文并打开抖音门店" }));
    expect(await sheet.findByRole("link", { name: "打开网页版" })).toHaveAttribute("href", douyin.webUrl);
    expect(note).toHaveBeenCalledExactlyOnceWith(shop.cards[0].cardId, "douyin");
    fireEvent.click(sheet.getByRole("button", { name: "关闭平台选择" }));
    await waitFor(/** 浏览器后退事件异步关闭面板。 */ (): void => { expect(screen.queryByRole("dialog")).toBeNull(); });
    expect(copy).toHaveBeenCalledExactlyOnceWith("排队时间有点长", true);
    expect(trigger).toHaveFocus();
    expect(input).toHaveValue("排队时间有点长");
  } finally {
    Object.assign(dialog, { showModal, close });
  }
});

it.each([1, 2, 3, 4, 5])("%i 星原话可直接送达商家，提交后仍可进入平台", async (score): Promise<void> => {
  const save = vi.spyOn(visits, "sendVisit").mockResolvedValue();
  showPlatforms(douyin);
  fireEvent.click(screen.getByRole("button", { name: score + " 星" }));
  const text = "希望增加收银人员。".repeat(50);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
  expect(screen.getByRole("button", { name: "复制原文并打开抖音门店" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "仅发送给商家" }));
  expect(await screen.findByRole("heading", { name: "反馈已送达" })).toBeVisible();
  expect(save).toHaveBeenCalledExactlyOnceWith(shop.cards[0].cardId, {
    score, itemId: null, tagIds: [], text, contentKind: "original",
  }, expect.any(String));
  expect(fetch).not.toHaveBeenCalledWith("/api/generate", expect.anything());
  expect(screen.getByRole("button", { name: "打开抖音门店" })).toBeEnabled();
});

it("平台确认复制当前稿，原文不被覆盖，单独发商家失败仍可重试", async (): Promise<void> => {
  const save = vi.spyOn(visits, "sendVisit").mockRejectedValueOnce(new Error("请稍后重试")).mockResolvedValue();
  const note = vi.spyOn(visits, "noteReviewLaunch").mockImplementation(vi.fn());
  showPlatforms(dianping);
  fireEvent.click(screen.getByRole("button", { name: "2 星" }));
  fireEvent.click(screen.getByRole("button", { name: /护理/ }));
  fireEvent.click(screen.getByRole("button", { name: "细致" }));
  vi.stubGlobal("fetch", vi.fn(/** 以请求编号模拟真实的 AI 整理响应。 */ async (url: string, init: RequestInit): Promise<Response> => {
    if (url !== "/api/generate") return new Response();
    return Response.json({
      requestId: JSON.parse(String(init.body)).requestId,
      kind: "review_draft", text: "护理很细致。", sourceItemId: "a", sourceTagIds: ["a1"], style: "natural", fallback: false,
    });
  }));
  const original = "护理确实细致，但等了很久。";
  fireEvent.change(screen.getByRole("textbox", { name: "补充感受" }), { target: { value: original } });
  fireEvent.click(screen.getByRole("button", { name: "AI 帮我写评价" }));
  const editor = await screen.findByRole("textbox", { name: "可编辑评价草稿" });
  const text = "护理过程细致，但等位太久。";
  fireEvent.change(editor, { target: { value: text } });
  const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue(true);
  expect(note).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "复制并去大众点评写评价" }));
  await waitFor(() => expect(note).toHaveBeenCalledExactlyOnceWith(shop.cards[0].cardId, "dianping"));
  expect(copy).toHaveBeenCalledExactlyOnceWith(text, true);
  expect(save).not.toHaveBeenCalled();
  note.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "修改素材" }));
  expect(screen.getByRole("textbox", { name: "补充感受" })).toHaveValue(original);
  fireEvent.click(screen.getByRole("button", { name: "复制原文" }));
  expect(await screen.findByText("原文已复制")).toBeVisible();
  expect(copy).toHaveBeenCalledWith(original);
  expect(note).not.toHaveBeenCalled();
  const launch = screen.getByRole("button", { name: "复制原文并去大众点评写评价" });
  copy.mockResolvedValueOnce(false);
  fireEvent.click(launch);
  expect(await screen.findByLabelText("手动复制评价")).toHaveValue(original);
  expect(note).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "直接打开大众点评" })).toBeEnabled();
  fireEvent.click(launch);
  expect(await screen.findByRole("img", { name: /直链二维码/ })).toBeVisible();
  expect(copy).toHaveBeenLastCalledWith(original, true);
  expect(screen.getByRole("link", { name: "打开网页版" })).toHaveAttribute("href", dianping.webUrl);
  expect(note).toHaveBeenCalledExactlyOnceWith(shop.cards[0].cardId, "dianping");
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "查看评价草稿" }));
  const submit = screen.getByRole("button", { name: "仅发送给商家" });
  fireEvent.click(submit);
  expect(await screen.findByRole("alert")).toHaveTextContent("请稍后重试");
  expect(screen.getByRole("textbox", { name: "可编辑评价草稿" })).toHaveValue(text);
  fireEvent.click(submit);
  expect(await screen.findByRole("heading", { name: "反馈已送达" })).toBeVisible();
  expect(save).toHaveBeenLastCalledWith(shop.cards[0].cardId, { score: 2, itemId: "a", tagIds: ["a1"], text, contentKind: "assisted" }, expect.any(String));
  expect(screen.queryByRole("button", { name: /复制/ })).toBeNull();
  expect(screen.getByRole("button", { name: "去大众点评写评价" })).toBeEnabled();
  fireEvent.click(screen.getByText("查看反馈内容"));
  expect(screen.getByText(text)).toBeVisible();
});

it("仅提交顾客确认的感受，合成后可编辑并前往所有平台", async () => {
  const save = vi.spyOn(visits, "sendVisit").mockResolvedValue();
  const launch = vi.spyOn(visits, "noteReviewLaunch").mockImplementation(vi.fn());
  const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue(true);
  showPlatforms(dianping, douyin);
  const generate = screen.getByRole("button", { name: "AI 帮我写评价" });
  fireEvent.click(screen.getByRole("button", { name: /剪发/ }));
  expect(generate).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "1 星" }));
  expect(generate).toBeEnabled();
  const draft = "这次头发剪得有点短，沟通倒是挺耐心的。";
  const api = vi.fn(async (url: string, init: RequestInit): Promise<Response> => {
    if (url !== "/api/generate") return new Response();
    const { requestId, payload } = JSON.parse(String(init.body));
    return Response.json(payload.experienceDetails ? {
      requestId, kind: "review_draft", text: draft, style: "natural",
      sourceItemId: "b", sourceTagIds: [], fallback: false,
    } : {
      kind: "review_suggestions", requestId, suggestions: ["剪得太短", "长短合适", "沟通很耐心"],
    });
  });
  vi.stubGlobal("fetch", api);
  fireEvent.click(generate);
  const options = await screen.findByRole("region", { name: "补充真实感受" });
  expect(generate).toBeDisabled();
  const choose = (name: string) => fireEvent.click(within(options).getByRole("button", { name }));
  choose("长短合适");
  choose("剪得太短");
  choose("长短合适");
  choose("沟通很耐心");
  expect(within(options).getByRole("button", { name: "长短合适" })).toHaveAttribute("aria-pressed", "false");
  expect(screen.queryByLabelText("可编辑评价草稿")).toBeNull();
  expect(screen.getByRole("textbox", { name: "补充感受" })).toHaveValue("");
  const calls = () => api.mock.calls.filter(([url]) => url === "/api/generate");
  expect(calls()).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "生成评价（2）" }));
  const editor = await screen.findByLabelText("可编辑评价草稿");
  expect(calls()).toHaveLength(2);
  const request = calls()[1][1];
  expect(JSON.parse(String(request.body)).payload).toMatchObject({
    experienceDetails: ["剪得太短", "沟通很耐心"], score: 1, variation: 1,
  });
  expect(editor).toHaveValue(draft);
  expect(screen.queryByText("长短合适")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "复制并去大众点评写评价" })).toBeEnabled();
  const platform = screen.getByRole("button", { name: "复制并打开抖音门店" });
  const text = "这次头发剪得太短了，不好扎起来。";
  fireEvent.change(editor, { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "仅复制" }));
  expect(await screen.findByText("评价已复制")).toBeVisible();
  expect(copy).toHaveBeenCalledExactlyOnceWith(text);
  expect(launch).not.toHaveBeenCalled();
  fireEvent.click(platform);
  await waitFor(() => expect(launch).toHaveBeenCalledExactlyOnceWith(shop.cards[0].cardId, "douyin"));
  expect(copy).toHaveBeenLastCalledWith(text, true);
  expect(save).not.toHaveBeenCalled();
});

it("流式换稿过程不可复制或发送，取消后保留顾客手改内容", async () => {
  showPlatforms(dianping);
  fireEvent.click(screen.getByRole("button", { name: "3 星" }));
  fireEvent.change(screen.getByLabelText("补充感受"), { target: { value: "剪完有点短" } });
  const api = vi.fn(async (url: string, init: RequestInit): Promise<Response> => {
    if (url !== "/api/generate") return new Response();
    const { requestId, payload } = JSON.parse(String(init.body));
    if (payload.variation === 1) return Response.json({
      requestId, kind: "review_draft", text: "这次头发剪完有点短。", style: "natural",
      sourceItemId: null, sourceTagIds: [], fallback: false,
    });
    const body = new ReadableStream({
      start(stream) {
        const frame = { type: "preview", text: "这次来剪头发" };
        stream.enqueue(new TextEncoder().encode(JSON.stringify(frame) + "\n"));
      },
    });
    return new Response(body, { headers: { "Content-Type": "application/x-ndjson" } });
  });
  vi.stubGlobal("fetch", api);
  fireEvent.click(screen.getByRole("button", { name: "AI 帮我写评价" }));
  const editor = await screen.findByLabelText("可编辑评价草稿");
  const text = "这次剪完比我想的短了些。";
  fireEvent.change(editor, { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "换一版" }));
  fireEvent.click(screen.getByRole("button", { name: "生成并替换" }));
  await waitFor(() => expect(editor).toHaveValue("这次来剪头发"));
  expect(editor).toHaveAttribute("readonly");
  expect(screen.getByRole("button", { name: "复制并去大众点评写评价" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "仅发送给商家" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "取消生成" }));
  expect(editor).toHaveValue(text);
  expect(editor).not.toHaveAttribute("readonly");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("手改后只合入增选感受，连续换稿不重新提交之前删去的内容", async () => {
  start(shop.facts);
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  fireEvent.click(screen.getByRole("button", { name: /剪发/ }));
  const payloads: Record<string, unknown>[] = [];
  const versions = ["剪得短了点。", "我挺喜欢这个长度，店里也干净。", "长度合适，店里挺干净的。", "店里很干净，头发长短也挺合适。"];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url !== "/api/generate") return new Response();
    const { requestId, payload } = JSON.parse(String(init.body));
    payloads.push(payload);
    return Response.json(payloads.length === 1
      ? { kind: "review_suggestions", requestId, suggestions: ["剪得太短", "店里干净"] }
      : { kind: "review_draft", requestId, text: versions[payloads.length - 2], style: "natural",
          sourceItemId: "b", sourceTagIds: [], fallback: false });
  }));
  click("AI 帮我写评价");
  fireEvent.click(await screen.findByRole("button", { name: "剪得太短" }));
  click("生成评价（1）");
  const editor = await screen.findByLabelText("可编辑评价草稿");
  fireEvent.change(editor, { target: { value: "" } });
  expect(screen.getByRole("button", { name: "换一版" })).toBeDisabled();
  const correction = "我挺喜欢这个长度。";
  fireEvent.change(editor, { target: { value: correction } });
  click("修改素材");
  click("店里干净");
  click("生成评价（2）");
  await screen.findByDisplayValue(versions[1]);
  expect(payloads[2]).toMatchObject({ previousDraft: correction, experienceDetails: ["店里干净"], variation: 1 });
  for (const variation of [2, 3]) {
    click("换一版");
    await screen.findByDisplayValue(versions[variation]);
    expect(payloads[variation + 1]).toMatchObject({
      variation, previousDraft: versions[variation - 1],
    });
    expect(payloads[variation + 1]).not.toHaveProperty("experienceDetails");
  }
});
