/**
 * 门店评价平台绑定的抽屉交互测试。只替换对话框环境与 HTTP，复用正式的链接规则和试打开组件。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Merchant, ReviewTarget } from "@/domain/a1/schema";
import { SHOP_ENTRY_LIMITS, type ShopConfig } from "@/domain/shops";
import { reviewPlatformLinks, reviewPlatformWebUrl } from "@/lib/review-platforms";
import { EntryEditor } from "./entry-editor";
import { PlatformDrawer } from "./entry-settings";

const { showModal, close } = HTMLDialogElement.prototype;
beforeEach(/** jsdom 中启用原生抽屉的打开状态。 */ () => {
  HTMLDialogElement.prototype.showModal = /** 显示抽屉。 */ function () { this.open = true; };
  HTMLDialogElement.prototype.close = /** 隐藏抽屉。 */ function () { this.open = false; };
});
afterEach(/** 取消残留请求，清理抽屉与测试桩。 */ () => {
  cleanup();
  Object.assign(HTMLDialogElement.prototype, { showModal, close });
  vi.unstubAllGlobals();
});

const merchant: Merchant = {
  id: "shop-one", name: "朝阳小馆", category: "restaurant", categoryLabel: "餐饮",
  address: "湖畔路 8 号", description: "", businessHours: "", reviewTargets: [],
};
const dianping: ReviewTarget = {
  id: "target-new", platform: "dianping", displayName: "大众点评", poiId: "branchA",
  webUrl: reviewPlatformWebUrl("dianping", "branchA"), ...reviewPlatformLinks("dianping", "branchA"),
  storeName: "朝阳小馆（湖畔路店）", storeAddress: "湖畔路12号",
};
const douyin: ReviewTarget = {
  id: "target-douyin", platform: "douyin", displayName: "抖音", poiId: "1234567890123456789",
  webUrl: reviewPlatformWebUrl("douyin", "1234567890123456789"), ...reviewPlatformLinks("douyin", "1234567890123456789"),
};
const legacy = { id: "target-old", platform: "dianping", displayName: "大众点评",
  webUrl: "https://m.dianping.com/shopinfo/100", appUrl: "dianping://" };

/** 从整店草稿打开抽屉，调用方能独立核实提交和取消两个边界。 */
function openDrawer(reviewTargets: ReviewTarget[] = [], validateOnOpen = false) {
  const apply = vi.fn();
  const dismiss = vi.fn();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { unmount } = render(<PlatformDrawer merchant={{ ...merchant, reviewTargets }} validateOnOpen={validateOnOpen}
    onApply={apply} onDismiss={dismiss} />);
  return { apply, dismiss, fetch, unmount };
}

/** 以按钮的无障碍名称触发实际交互。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** 在同一输入区域改写分享原文，验证更换输入会撤销上次解析。 */
function paste(value: string): void {
  fireEvent.change(screen.getByLabelText("门店分享内容"), { target: { value } });
}

describe("第三方评价平台绑定", /** 检查固定列表、分享解析、核对和整店草稿边界。 */ () => {
  it("新门店只显示固定四个平台，返回列表不会保留候选或新增平台", /** 更多平台仅对历史配置可见。 */ () => {
    const { apply, fetch } = openDrawer();
    expect(screen.getAllByRole("region").map(/** 读取列表中的平台顺序。 */ row => row.getAttribute("aria-label")))
      .toEqual(["大众点评", "美团", "抖音", "小红书"]);
    expect(screen.queryByRole("button", { name: "更多平台" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    click("绑定美团");
    expect(screen.getByRole("dialog", { name: "绑定美团" })).toBeVisible();
    expect(screen.getByLabelText("门店分享内容")).toHaveFocus();
    paste("粘贴内容");
    click("返回平台列表");
    expect(screen.getByRole("button", { name: "绑定美团" })).toBeVisible();
    click("绑定美团");
    expect(screen.getByLabelText("门店分享内容")).toHaveValue("");
    expect(fetch).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it("整段分享自动解析，地址差异提醒后试打开，明确确认直接更新草稿", /** 不提交分享原文及临时标记。 */ async () => {
    const { apply, fetch } = openDrawer();
    fetch.mockResolvedValueOnce(Response.json({ target: { ...dianping, needsConfirmation: true } }));
    click("绑定大众点评");
    const text = "朝阳小馆（湖畔路店）\n湖畔路12号 " + dianping.webUrl + "?source=private";
    paste(text);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("地址与当前门店不一致");
    expect(alert).toHaveTextContent("请试打开并核对分店");
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/merchant/shops/shop-one/review-targets/resolve",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ text }) }));
    expect(screen.getByText("朝阳小馆（湖畔路店）")).toBeVisible();
    expect(screen.getByText("湖畔路12号")).toBeVisible();
    expect(screen.getByText("写评价页")).toBeVisible();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "应用到草稿" })).toBeNull();
    click("试打开");
    expect(screen.getByRole("img", { name: "大众点评 App 直链二维码" })).toBeVisible();
    expect(screen.getByRole("link", { name: "打开网页版" })).toHaveAttribute("href", dianping.webUrl);
    expect(apply).not.toHaveBeenCalled();
    click("确认绑定");
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ ...dianping, verifiedAt: expect.stringMatching(/Z$/u) }]);
    expect(apply.mock.calls[0][0][0]).not.toHaveProperty("needsConfirmation");
  });

  it("小红书原生分享自动解析，平台无法验证分店时即便名称地址一致仍提醒", /** 登录拦截不冒充验证成功。 */ async () => {
    const { apply, fetch } = openDrawer();
    const target = { id: "red", platform: "xiaohongshu", displayName: "小红书", poiId: "place001",
      webUrl: reviewPlatformWebUrl("xiaohongshu", "place001"), ...reviewPlatformLinks("xiaohongshu", "place001"),
      storeName: merchant.name, storeAddress: merchant.address };
    fetch.mockResolvedValueOnce(Response.json({ target: { ...target, needsConfirmation: true } }));
    click("绑定小红书");
    paste("xhsdiscover://poi/place001");
    expect(await screen.findByRole("alert")).toHaveTextContent("平台未能验证此门店");
    expect(screen.getByText(/门店页/u)).toBeVisible();
    click("确认绑定");
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ ...target, verifiedAt: expect.any(String) }]);
  });

  it("平台不符先提示，主动切换后复用解析结果，仅改动识别的平台", /** 长数字标识不转数值。 */ async () => {
    const { apply, fetch } = openDrawer([legacy]);
    fetch.mockResolvedValueOnce(Response.json({ target: douyin }));
    click("改绑大众点评");
    paste(douyin.webUrl);
    click("解析链接");
    expect(await screen.findByRole("alert")).toHaveTextContent("这是抖音的链接，当前正在配置大众点评");
    expect(screen.queryByRole("button", { name: "确认改绑" })).toBeNull();
    click("切换到抖音");
    expect(screen.getByRole("dialog", { name: "绑定抖音" })).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("地址信息不完整");
    expect(screen.getByText("门店 ID 1234567890123456789")).toBeVisible();
    click("确认绑定");
    expect(fetch).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledExactlyOnceWith([legacy, { ...douyin, verifiedAt: expect.any(String) }]);
  });

  it("改绑旧链接保留标识、顺序和其他平台配置", /** 改写原文后不能确认旧候选。 */ async () => {
    const custom = { id: "custom-one", platform: "custom-brand", displayName: "品牌", webUrl: "https://example.com" };
    const { apply, fetch } = openDrawer([legacy, custom]);
    fetch.mockResolvedValueOnce(Response.json({ target: dianping })).mockResolvedValueOnce(Response.json({ target: dianping }));
    click("改绑大众点评");
    paste(dianping.webUrl);
    click("解析链接");
    await screen.findByRole("button", { name: "确认改绑" });
    paste("改写内容");
    expect(screen.queryByRole("button", { name: "确认改绑" })).toBeNull();
    click("解析链接");
    await screen.findByRole("button", { name: "确认改绑" });
    click("确认改绑");
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ ...dianping, id: legacy.id, verifiedAt: expect.any(String) }, custom]);
  });

  it("旧 Google 和自定义平台仅在更多平台编辑，移除和改址不误用旧协议", /** 手动入口不新增平台。 */ () => {
    const custom = { id: "one", platform: "brand", displayName: "品牌", webUrl: "https://example.com/1", appUrl: "brand:shop/1" };
    const google = { id: "google", platform: "google", displayName: "Google", webUrl: "https://maps.google.com/" };
    const { apply } = openDrawer([custom, legacy, google]);
    expect(screen.queryByDisplayValue("Google")).toBeNull();
    click("更多平台");
    expect(screen.getByDisplayValue("Google")).toBeVisible();
    expect(screen.queryByRole("button", { name: /添加/u })).toBeNull();
    click("移除Google");
    const input = screen.getByLabelText("评价页面链接");
    fireEvent.change(input, { target: { value: "https://example.com/2" } });
    expect(screen.getByLabelText("App 跳转地址（选填）")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("App 跳转地址（选填）"), { target: { value: "brand:shop/2" } });
    fireEvent.change(input, { target: { value: "https://example.com/2/" } });
    click("应用到草稿");
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ ...custom, webUrl: "https://example.com/2/", appUrl: "brand:shop/2" }, legacy]);
  });

  it("失效链接不能试打开，重新验证失败保留输入并支持重试和取消", /** 保存校验时定位失效行。 */ async () => {
    const { apply, fetch, dismiss } = openDrawer([{ ...dianping, appUrl: "dianping://shopinfo?id=999" }], true);
    expect(screen.getByRole("button", { name: "改绑大众点评" })).toHaveFocus();
    expect(screen.queryByRole("button", { name: "试打开" })).toBeNull();
    fetch.mockResolvedValueOnce(Response.json({ error: "分享链接已失效" }, { status: 422 }))
      .mockResolvedValueOnce(Response.json({ target: dianping }));
    click("重新验证大众点评");
    expect(await screen.findByRole("alert")).toHaveTextContent("分享链接已失效");
    expect(screen.getByLabelText("门店分享内容")).toHaveValue(dianping.webUrl);
    click("重新解析");
    await screen.findByRole("button", { name: "确认改绑" });
    click("取消");
    expect(dismiss).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it("重新验证同一分店保留资料，换分店不带入", /** 只沿用已识别同一门店的资料。 */ async () => {
    const { apply, fetch } = openDrawer([dianping]);
    const next = { id: "branch-new", displayName: "大众点评", platform: "dianping", poiId: "branchB",
      ...reviewPlatformLinks("dianping", "branchB"), webUrl: reviewPlatformWebUrl("dianping", "branchB") };
    fetch.mockResolvedValueOnce(Response.json({ target: { ...dianping, storeAddress: undefined, storeName: undefined } }))
      .mockResolvedValueOnce(Response.json({ target: next }));
    click("重新验证大众点评");
    expect(await screen.findByText(/沿用上次分享/u)).toBeVisible();
    expect(screen.getByText("湖畔路12号")).toBeVisible();
    click("返回平台列表");
    click("改绑大众点评");
    paste(next.webUrl);
    click("解析链接");
    expect(await screen.findByRole("alert")).toHaveTextContent("地址信息不完整");
    click("确认改绑");
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ ...next, id: dianping.id, verifiedAt: expect.any(String) }]);
  });

  it("修改原文和关闭抽屉会中止请求，旧响应不能覆盖新输入", /** 模拟网络晚返回。 */ async () => {
    const { fetch, unmount } = openDrawer();
    const old = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(old.promise).mockReturnValueOnce(Promise.withResolvers<Response>().promise);
    click("绑定大众点评");
    paste("旧分享");
    click("解析链接");
    await waitFor(/** 确认旧请求已经发出。 */ () => expect(fetch).toHaveBeenCalledOnce());
    paste("新分享");
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    await act(/** 忽略已取消但仍返回的结果。 */ async () => old.resolve(Response.json({ target: dianping })));
    expect(screen.getByLabelText("门店分享内容")).toHaveValue("新分享");
    expect(screen.queryByRole("button", { name: "确认绑定" })).toBeNull();
    click("解析链接");
    await waitFor(/** 关闭前第二个请求必须已发出。 */ () => expect(fetch).toHaveBeenCalledTimes(2));
    unmount();
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
  });

  it("列表已满限制新增和跨平台切换，允许解绑指定记录", /** 确认解绑前取消不会更改草稿。 */ async () => {
    const others = Array.from({ length: SHOP_ENTRY_LIMITS.maxPlatforms - 1 }, /** 填满历史名额。 */ (_, index) =>
      ({ id: "other-" + index, platform: "custom-" + index, displayName: "官网", webUrl: "https://example.com" }));
    const { apply, fetch } = openDrawer([legacy, ...others]);
    fetch.mockResolvedValueOnce(Response.json({ target: douyin }));
    expect(screen.getByRole("button", { name: "绑定抖音" })).toBeDisabled();
    click("改绑大众点评");
    paste(douyin.webUrl);
    click("解析链接");
    await screen.findByRole("button", { name: "切换到抖音" });
    click("切换到抖音");
    expect(screen.getByRole("alert")).toHaveTextContent("数量已达上限");
    click("返回平台列表");
    click("解绑大众点评");
    const dialog = within(screen.getByRole("dialog", { name: "解绑大众点评？" }));
    fireEvent.click(dialog.getByRole("button", { name: "取消" }));
    expect(apply).not.toHaveBeenCalled();
    click("解绑大众点评");
    click("确认解绑");
    expect(apply).toHaveBeenCalledExactlyOnceWith(others);
  });

  it("确认直接写入整店草稿并提醒保存，保存前重新绑定保留正式标识", /** 验证抽屉关闭和正式版本未被覆盖。 */ async () => {
    const saved: ShopConfig = { merchant: { ...merchant, reviewTargets: [legacy] }, status: "active", enabledApps: ["a1"],
      a2SamplePack: null, version: 1, items: [], facts: [], photos: [], cards: [] };
    const shop = { ...saved, merchant: { ...merchant, name: "未保存的新店名" } };
    const onChange = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ target: dianping })));
    const { rerender } = render(<EntryEditor saved={saved} shop={shop} onChange={onChange} onEditTags={vi.fn()} />);
    click("评价平台");
    click("绑定大众点评");
    paste(dianping.webUrl);
    click("解析链接");
    await screen.findByRole("button", { name: "确认绑定" });
    click("确认绑定");
    expect(screen.queryByRole("dialog")).toBeNull();
    const updated = onChange.mock.calls[0][0];
    expect(updated.merchant).toMatchObject({ name: "未保存的新店名", reviewTargets: [{ id: legacy.id, poiId: dianping.poiId }] });
    rerender(<EntryEditor saved={saved} shop={updated} onChange={onChange} onEditTags={vi.fn()} />);
    expect(screen.getByText("评价平台已更新，保存门店后生效。")).toBeVisible();
    rerender(<EntryEditor saved={updated} shop={updated} onChange={onChange} onEditTags={vi.fn()} />);
    expect(screen.queryByText("评价平台已更新，保存门店后生效。")).toBeNull();
  });
});
