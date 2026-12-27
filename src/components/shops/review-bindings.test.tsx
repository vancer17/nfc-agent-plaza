/**
 * 门店评价平台绑定的抽屉交互测试。只替换对话框环境与 HTTP，复用正式的链接规则和试打开组件。
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Merchant, ReviewTarget } from "@/domain/a1/schema";
import { SHOP_ENTRY_LIMITS } from "@/domain/shops";
import { reviewPlatformLinks, reviewPlatformWebUrl } from "@/lib/review-platforms";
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

/** 核对后选择添加或替换。 */
function confirm(label: string): void {
  fireEvent.click(screen.getByRole("checkbox", { name: "我已核对，确认是本店" }));
  click(label);
}

describe("第三方评价平台绑定", /** 检查解析、核对、历史兼容及应用边界。 */ () => {
  it("分享文案仅提交给解析接口，提示分店差异，核对后再应用到草稿", /** 试打开不触发保存。 */ async () => {
    const { apply, fetch } = openDrawer();
    fetch.mockResolvedValueOnce(Response.json({ target: dianping }));
    const text = "朝阳小馆（湖畔路店）\n湖畔路12号 " + dianping.webUrl + "?source=private";
    paste(text);
    click("解析链接");
    expect(await screen.findByRole("alert")).toHaveTextContent("地址与当前门店不一致");
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/merchant/shops/shop-one/review-targets/resolve",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ text }) }));
    expect(screen.getByText("朝阳小馆（湖畔路店）")).toBeVisible();
    expect(screen.getByText("湖畔路12号")).toBeVisible();
    expect(screen.getByText("写评价页")).toBeVisible();
    expect(screen.getByRole("button", { name: "确认绑定" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "应用到草稿" })).toBeNull();
    click("试打开");
    expect(screen.getByRole("img", { name: "大众点评 App 直链二维码" })).toBeVisible();
    expect(screen.getByRole("link", { name: "打开网页版" })).toHaveAttribute("href", dianping.webUrl);
    confirm("确认绑定");
    expect(apply).not.toHaveBeenCalled();
    expect(screen.getByLabelText("门店分享内容")).toHaveValue("");
    click("应用到草稿");
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ ...dianping, verifiedAt: expect.stringMatching(/Z$/u) }]);
  });

  it("长标识门店缺少地址时提示核对，改写文案后撤销勾选", /** 不能沿用上一个候选的确认。 */ async () => {
    const { apply, fetch } = openDrawer();
    fetch.mockResolvedValueOnce(Response.json({ target: douyin })).mockResolvedValueOnce(Response.json({ target: dianping }));
    paste(douyin.webUrl);
    click("解析链接");
    expect(await screen.findByRole("alert")).toHaveTextContent("地址信息不完整");
    expect(screen.getByText("门店页")).toBeVisible();
    expect(screen.getByText("门店 ID 1234567890123456789")).toBeVisible();
    fireEvent.click(screen.getByRole("checkbox"));
    paste(dianping.webUrl);
    expect(screen.queryByRole("checkbox")).toBeNull();
    click("解析链接");
    expect(await screen.findByRole("button", { name: "确认绑定" })).toBeDisabled();
    click("清空");
    click("应用到草稿");
    expect(apply).not.toHaveBeenCalled();
  });

  it("定向改绑拒绝跨平台，重试成功只替换同一记录，保留旧标识及顺序", /** 其他平台原样保留。 */ async () => {
    const { apply, fetch } = openDrawer([legacy, { id: "custom-one", platform: "custom-brand",
      displayName: "品牌", webUrl: "https://example.com" }]);
    fetch.mockResolvedValueOnce(Response.json({ target: douyin })).mockResolvedValueOnce(Response.json({ target: dianping }));
    click("改绑");
    expect(screen.getByLabelText("门店分享内容")).toHaveFocus();
    paste(douyin.webUrl);
    click("解析链接");
    expect(await screen.findByRole("alert")).toHaveTextContent("请使用大众点评");
    paste(dianping.webUrl);
    click("解析链接");
    await screen.findByRole("button", { name: "确认改绑" });
    confirm("确认改绑");
    click("应用到草稿");
    expect(apply).toHaveBeenCalledExactlyOnceWith([
      { ...dianping, id: legacy.id, verifiedAt: expect.any(String) }, expect.objectContaining({ platform: "custom-brand" }),
    ]);
  });

  it("旧链接仍可手动修改，改写地址后不再沿用旧的 App 入口", /** 无需解析也可继续编辑历史数据。 */ () => {
    const { apply, fetch } = openDrawer([legacy]);
    fireEvent.change(screen.getByLabelText("大众点评门店链接"), { target: { value: dianping.webUrl } });
    fireEvent.change(screen.getByLabelText("小红书门店链接"), { target: { value: "https://www.xiaohongshu.com/" } });
    click("应用到草稿");
    expect(fetch).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ ...legacy, webUrl: dianping.webUrl, appUrl: undefined },
      expect.objectContaining({ platform: "xiaohongshu", webUrl: "https://www.xiaohongshu.com/" })]);
  });

  it("手动平台换店时清除旧应用地址，保留手动更新的地址", () => {
    const custom = { id: "one", platform: "brand", displayName: "品牌", webUrl: "https://example.com/1", appUrl: "brand:shop/1" };
    const red = { id: "red", platform: "xiaohongshu", displayName: "小红书", webUrl: "https://www.xiaohongshu.com/1",
      appUrl: "xhsdiscover://shop/1" };
    const { apply } = openDrawer([custom, red]);
    const input = screen.getByLabelText("评价页面链接");
    fireEvent.change(input, { target: { value: "https://example.com/2" } });
    expect(screen.getByLabelText("App 跳转地址（选填）")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("App 跳转地址（选填）"), { target: { value: "brand:shop/2" } });
    fireEvent.change(input, { target: { value: "https://example.com/2/" } });
    fireEvent.change(screen.getByLabelText("小红书门店链接"), { target: { value: "https://www.xiaohongshu.com/2" } });
    click("应用到草稿");
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ ...custom, webUrl: "https://example.com/2/", appUrl: "brand:shop/2" },
      { ...red, webUrl: "https://www.xiaohongshu.com/2", appUrl: undefined }]);
  });

  it("失效候选禁止试打开，解析失败可退回，再次核对只影响抽屉草稿", /** 取消抽屉不应用修复。 */ async () => {
    const { apply, fetch, dismiss } = openDrawer([{ ...dianping, appUrl: "dianping://shopinfo?id=999" }], true);
    expect(screen.getByRole("button", { name: "改绑" })).toHaveFocus();
    expect(screen.queryByRole("button", { name: "试打开" })).toBeNull();
    fetch.mockResolvedValueOnce(Response.json({ error: "分享链接已失效" }, { status: 422 }))
      .mockResolvedValueOnce(Response.json({ target: dianping }));
    click("重新解析");
    expect(await screen.findByRole("alert")).toHaveTextContent("分享链接已失效");
    expect(screen.getByLabelText("门店分享内容")).toHaveValue(dianping.webUrl);
    click("取消改绑");
    click("重新解析");
    await screen.findByRole("button", { name: "确认改绑" });
    confirm("确认改绑");
    click("取消");
    expect(dismiss).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it("重新解析标准链接时保留同门店的资料，换分店时不带入", /** 只有相同平台的同一分店可以补齐缺失资料。 */ async () => {
    const { apply, fetch } = openDrawer([dianping]);
    const next = { id: "branch-new", displayName: "大众点评", platform: "dianping", poiId: "branchB",
      ...reviewPlatformLinks("dianping", "branchB"), webUrl: reviewPlatformWebUrl("dianping", "branchB") };
    fetch.mockResolvedValueOnce(Response.json({ target: { ...dianping, storeAddress: undefined, storeName: undefined } }))
      .mockResolvedValueOnce(Response.json({ target: next }));
    click("重新解析");
    expect(await screen.findByText(/沿用上次分享/u)).toBeVisible();
    confirm("确认改绑");
    expect(screen.getByText("湖畔路12号")).toBeVisible();
    click("改绑");
    paste(next.webUrl);
    click("解析链接");
    expect(await screen.findByRole("alert")).toHaveTextContent("地址信息不完整");
    confirm("确认改绑");
    click("应用到草稿");
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ ...next, id: dianping.id, verifiedAt: expect.any(String) }]);
  });

  it("修改原文和关闭抽屉会中止请求，旧响应不能覆盖新输入", /** 模拟网络晚返回。 */ async () => {
    const { fetch, unmount } = openDrawer();
    const old = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(old.promise).mockReturnValueOnce(new Promise<Response>(/** 关闭前保持等待。 */ () => {}));
    paste("旧分享");
    click("解析链接");
    paste("新分享");
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    await act(/** 忽略已取消但仍返回的网络结果。 */ async () => old.resolve(Response.json({ target: dianping })));
    expect(screen.getByLabelText("门店分享内容")).toHaveValue("新分享");
    expect(screen.queryByRole("checkbox")).toBeNull();
    click("解析链接");
    unmount();
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
  });

  it("平台已满时可以改绑，移除后重新添加仍使用旧标识", /** 新平台不可绕过上限。 */ async () => {
    const others = Array.from({ length: SHOP_ENTRY_LIMITS.maxPlatforms - 1 }, /** 填满其余平台名额。 */ (_, index) =>
      ({ id: "other-" + index, platform: "custom-" + index, displayName: "官网", webUrl: "https://example.com" }));
    const { apply, fetch } = openDrawer([legacy, ...others]);
    fetch.mockResolvedValueOnce(Response.json({ target: douyin }))
      .mockResolvedValueOnce(Response.json({ target: dianping })).mockResolvedValueOnce(Response.json({ target: dianping }));
    paste(douyin.webUrl);
    click("解析链接");
    expect(await screen.findByRole("alert")).toHaveTextContent("数量已达上限");
    paste(dianping.webUrl);
    click("解析链接");
    await screen.findByRole("button", { name: "确认改绑" });
    confirm("确认改绑");
    click("移除");
    paste(dianping.webUrl);
    click("解析链接");
    await screen.findByRole("button", { name: "确认绑定" });
    confirm("确认绑定");
    click("应用到草稿");
    expect(apply).toHaveBeenCalledExactlyOnceWith([...others, { ...dianping, id: legacy.id, verifiedAt: expect.any(String) }]);
  });
});
