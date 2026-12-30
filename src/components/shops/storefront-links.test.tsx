/** 门店管理入口验证。使用真实草稿和抽屉，替代浏览器对话框、剪贴板和分享接口。 */
import { createRef, useState, type ReactElement } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShopConfig } from "@/domain/shops";
import { copyText } from "@/lib/clipboard";
import { EntryEditor, type EntryEditorHandle } from "./entry-editor";
import { StoreShareButton } from "./storefront-links";

vi.mock("@/lib/clipboard", /** 记录实际复制的公开地址。 */ () => ({ copyText: vi.fn().mockResolvedValue(true) }));
const { showModal, close } = HTMLDialogElement.prototype;
beforeEach(/** jsdom 仅模拟对话框可见性，真实焦点还原由浏览器回归覆盖。 */ () => {
  HTMLDialogElement.prototype.showModal = /** 打开抽屉。 */ function () { this.open = true; };
  HTMLDialogElement.prototype.close = /** 收起抽屉。 */ function () { this.open = false; };
});
afterEach(/** 先关闭所有面板，再还原浏览器接口。 */ () => {
  cleanup();
  localStorage.clear();
  Object.assign(HTMLDialogElement.prototype, { showModal, close });
  vi.unstubAllGlobals();
});

const saved: ShopConfig = {
  merchant: { id: "shop-one", name: "门店名称", category: "restaurant", categoryLabel: "餐饮",
    address: "", description: "", businessHours: "", reviewTargets: [] },
  status: "active", enabledApps: ["a1", "a2", "a3"], a2SamplePack: null, version: 1, items: [], facts: [], photos: [],
  cards: [{ cardId: "TABLE1", pointId: "table-1", merchantId: "shop-one", pointType: "table", pointLabel: "一号桌" }],
};

/** 受控门店表单只在抽屉应用或开关切换时提交修改，保存版本固定。 */
function Form({ initial = saved, changed }: { initial?: ShopConfig; changed: (shop: ShopConfig) => void }): ReactElement {
  const [shop, setShop] = useState(initial);
  return <>
    <StoreShareButton saved={initial} />
    <EntryEditor shop={shop} saved={initial} onEditTags={vi.fn()}
      onChange={/** 回写新草稿并记录提交值。 */ next => { changed(next); setShop(next); }} />
  </>;
}

/** 只点击无障碍名称匹配的按钮。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** 填写指定字段，保留真实受控输入路径。 */
function fill(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe("已保存的顾客分享与商家体验", /** 检查访问来源、真实目标和延迟加载。 */ () => {
  it("门店主页不借用实体卡，复制与二维码只使用接口返回值", /** 验证线上链接。 */ async () => {
    const url = "https://customer.example/s/shop-one";
    const qrUrl = "/api/stores/shop-one/qr";
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ url, qrUrl }))
      .mockResolvedValueOnce(Response.json({ url: url + "/member", qrUrl: qrUrl + "?app=a3" }));
    vi.stubGlobal("fetch", fetch);
    render(<Form changed={vi.fn()} />);
    expect(fetch).not.toHaveBeenCalled();
    click("分享门店主页");
    const home = within(screen.getByRole("dialog", { name: "分享 · 线上门店" }));
    const experience = home.getByRole("link", { name: "在工作台体验" });
    expect(experience).toHaveAttribute("href", "/merchant/stores/shop-one/experience");
    expect(experience).not.toHaveAttribute("target");
    const publicLink = await home.findByRole("link", { name: /以顾客身份打开门店首页/ });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/stores/shop-one/share", expect.anything());
    expect(publicLink).toHaveAttribute("target", "_blank");
    expect(publicLink).toHaveAttribute("href", url);
    click("复制链接");
    expect(await home.findByRole("status")).toHaveTextContent("顾客链接已复制");
    expect(copyText).toHaveBeenCalledWith(url);
    expect(home.getByRole("img", { name: "顾客页面二维码" })).toHaveProperty("src", new URL(qrUrl, location.href).href);
    fill("体验与分享入口", "a3");
    expect(await home.findByRole("link", { name: /以顾客身份打开碰入会/ })).toHaveAttribute("href", url + "/member");
    expect(fetch).toHaveBeenLastCalledWith("/api/stores/shop-one/share?app=a3", expect.anything());
    expect(experience).toHaveAttribute("href", "/merchant/stores/shop-one/experience/member");
  });

  it("点位各应用和首页共享实体卡，商家同窗体验，顾客分享同步切换", /** 覆盖商家与顾客的两套目标。 */ async () => {
    const cases = [
      ["", "门店首页", "/merchant/stores/shop-one/experience/point/TABLE1", ""],
      ["a1", "到店评价", "/agents/experience-assistant?from=workspace&shop=shop-one&card=TABLE1", "/experience"],
      ["a2", "碰卡出片", "/agents/tap-video?shop=shop-one&card=TABLE1", "/video"],
      ["a3", "碰入会", "/agents/tap-member?shop=shop-one&card=TABLE1", "/member"],
      ["a5", "碰卡 AI 店长", "/merchant/stores/shop-one/experience/point/TABLE1/manager", "/manager"],
    ];
    const fetch = vi.fn();
    const endpoint = "/api/stores/entry/TABLE1";
    for (const [app, , , path] of cases) fetch.mockResolvedValueOnce(Response.json({
      url: "https://customer.example/t/TABLE1" + path, qrUrl: endpoint + "/qr" + (app ? "?app=" + app : ""),
    }));
    vi.stubGlobal("fetch", fetch);
    const changed = vi.fn();
    render(<Form initial={{ ...saved, enabledApps: [...saved.enabledApps, "a5"] }} changed={changed} />);
    expect(screen.queryByRole("checkbox", { name: "碰卡 AI 店长" })).toBeNull();
    expect(screen.getByRole("link", { name: "管理接待" })).toHaveAttribute("href", "/agents/tap-manager?shop=shop-one");
    fireEvent.click(screen.getByRole("checkbox", { name: "碰入会" }));
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ enabledApps: ["a1", "a2", "a5"] }));
    expect(screen.getByText("待关闭")).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
    click("分享点位 · 一号桌");
    const point = within(screen.getByRole("dialog", { name: "分享 · 一号桌" }));
    for (const [app, name, destination, path] of cases) {
      fill("体验与分享入口", app);
      expect(point.getByRole("link", { name: "在工作台体验" })).toHaveAttribute("href", destination);
      const link = await point.findByRole("link", { name: "以顾客身份打开" + name + " · 新窗口" });
      const suffix = app ? "?app=" + app : "";
      expect(fetch).toHaveBeenLastCalledWith(endpoint + "/share" + suffix, expect.anything());
      expect(link).toHaveAttribute("href", "https://customer.example/t/TABLE1" + path);
      expect(point.getByRole("img")).toHaveProperty("src", new URL(endpoint + "/qr" + suffix, location.href).href);
    }
  });

  it("首次打开或切换分享对象不提醒，重开面板发现网关变更时展示新地址并提醒更换旧卡",
    /** 同一门店的线上和实体入口共享站点地址，二维码始终按来源加载。 */
    async (): Promise<void> => {
      const point = "/api/stores/entry/TABLE1/qr";
      const url = "http://192.168.0.101/t/TABLE1";
      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(Response.json({ url: "http://192.168.10.39/s/shop-one", qrUrl: "/api/stores/shop-one/qr" }))
        .mockResolvedValueOnce(Response.json({ url: "http://192.168.10.39/t/TABLE1", qrUrl: point }))
        .mockResolvedValueOnce(Response.json({ url, qrUrl: point })));
      render(<Form changed={vi.fn()} />);
      for (const label of ["分享门店主页", "分享点位 · 一号桌"]) {
        click(label);
        await screen.findByLabelText("顾客链接");
        expect(screen.queryByText(/顾客入口地址已变化/)).toBeNull();
        click("关闭");
      }
      click("分享点位 · 一号桌");
      expect(await screen.findByRole("alert")).toHaveTextContent("顾客入口地址已变化");
      expect(screen.getByLabelText("顾客链接")).toHaveValue(url);
      expect(screen.getByRole("img", { name: "顾客页面二维码" })).toHaveProperty("src", new URL(point, location.href).href);
      click("复制链接");
      expect(copyText).toHaveBeenCalledWith(url);
    },
  );

  it("分享失败可继续体验，重试后提示本机地址，复制失败可手动复制", /** 不用工作台地址替代分享链接。 */ async () => {
    const url = "http://127.0.0.1:3100/t/TABLE1";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ error: "无法分享" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ url, qrUrl: "/api/stores/entry/TABLE1/qr" })));
    vi.stubGlobal("isSecureContext", false);
    vi.mocked(copyText).mockImplementationOnce(/** HTTP 降级执行前必须选中模态框内的地址。 */ async () => {
      const input = screen.getByRole<HTMLInputElement>("textbox", { name: "顾客链接" });
      expect(input.selectionStart).toBe(0);
      expect(input.selectionEnd).toBe(url.length);
      return false;
    });
    render(<Form changed={vi.fn()} />);
    click("分享点位 · 一号桌");
    expect(await screen.findByRole("alert")).toHaveTextContent("无法分享");
    expect(screen.getByRole("link", { name: "在工作台体验" })).toHaveAttribute("href", "/merchant/stores/shop-one/experience/point/TABLE1");
    click("重试");
    expect(await screen.findByRole("alert")).toHaveTextContent("此链接指向本机");
    click("复制链接");
    expect(await screen.findByRole("status")).toHaveTextContent("手动复制");
    expect(screen.getByLabelText("顾客链接")).toHaveFocus();
  });

  it.each(["draft", "paused"] as const)("%s 门店保留编辑，不暴露工作台体验和公开地址",
    /** 不请求未开放的分享接口。 */ status => {
      vi.stubGlobal("fetch", vi.fn());
      render(<Form initial={{ ...saved, status }} changed={vi.fn()} />);
      expect(screen.getByRole("button", { name: "编辑点位 · 一号桌" })).toBeEnabled();
      expect(screen.queryByRole("button", { name: /分享/ })).toBeNull();
      expect(screen.queryByRole("link", { name: /在工作台体验|以顾客身份打开/ })).toBeNull();
      expect(screen.getByRole("button", { name: "出片素材" })).toHaveAttribute("aria-haspopup", "dialog");
      expect(fetch).not.toHaveBeenCalled();
    });
});

describe("门店应用与点位的局部草稿", /** 编辑到应用时才写入总表单。 */ () => {
  it("偏好问题可在开通前设置，空值和重复选项留在抽屉内纠正，取消不会污染全店草稿", /** 检查 2 至 6 个选项边界。 */ () => {
    const changed = vi.fn();
    render(<Form initial={{ ...saved, enabledApps: [] }} changed={changed} />);
    click("偏好问题");
    click("添加选项");
    click("添加选项");
    expect(screen.getByRole("button", { name: "添加选项" })).toBeDisabled();
    click("应用到草稿");
    expect(screen.getByLabelText("偏好选项 5")).toHaveFocus();
    fill("偏好选项 5", "早餐");
    fill("偏好选项 6", " 早餐 ");
    click("应用到草稿");
    expect(screen.getByRole("alert")).toHaveTextContent("重复");
    expect(screen.getByLabelText("偏好选项 6")).toHaveFocus();
    click("取消");
    expect(changed).not.toHaveBeenCalled();
    click("偏好问题");
    click("移除偏好选项 4");
    click("移除偏好选项 3");
    expect(screen.getByRole("button", { name: "移除偏好选项 2" })).toBeDisabled();
    fill("偏好问题", " 最看重什么？ ");
    click("应用到草稿");
    expect(changed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      enabledApps: [], memberPreference: expect.objectContaining({ question: "最看重什么？" }),
    }));
  });

  it("旧草稿错误可直接定位，平台地址禁止凭据和非 HTTPS，支持自定义跳转", /** 检查保存定位和协议校验。 */ () => {
    const ref = createRef<EntryEditorHandle>();
    const changed = vi.fn();
    const target = { id: "review", platform: "custom-site", displayName: "官网", webUrl: "http://example.com" };
    const shop = { ...saved, merchant: { ...saved.merchant, reviewTargets: [target] } };
    render(<EntryEditor ref={ref} shop={shop} saved={saved} onChange={changed} onEditTags={vi.fn()} />);
    act(/** 模拟整店校验触发纠错。 */ () => ref.current?.editPlatforms());
    expect(screen.getByLabelText("评价页面链接")).toHaveFocus();
    fill("评价页面链接", "https://user:pw@example.com/");
    click("应用到草稿");
    expect(screen.getByRole("alert")).toHaveTextContent("登录凭据");
    fill("评价页面链接", "https://example.com/");
    fill("App 跳转地址（选填）", "invalid");
    click("应用到草稿");
    expect(screen.getByLabelText("App 跳转地址（选填）")).toHaveFocus();
    expect(changed).not.toHaveBeenCalled();
    fill("App 跳转地址（选填）", "brand://review");
    click("应用到草稿");
    expect(changed).toHaveBeenCalledExactlyOnceWith({ ...shop, merchant: { ...shop.merchant,
      reviewTargets: [{ ...target, webUrl: "https://example.com/", appUrl: "brand://review" }] } });
  });

  it("新点位校验后加入草稿，已保存点位可撤销移除并保留历史卡号", /** 检查原码提醒和顺序。 */ () => {
    const changed = vi.fn();
    render(<Form changed={changed} />);
    click("添加点位");
    click("应用到草稿");
    expect(screen.getByLabelText("点位名称")).toHaveFocus();
    click("取消");
    expect(changed).not.toHaveBeenCalled();
    click("添加点位");
    fill("点位名称", "前台");
    fill("点位类型", "front_desk");
    click("应用到草稿");
    const point = within(screen.getByRole("group", { name: "点位入口 · 前台" }));
    expect(point.getAllByText("前台")).toHaveLength(1);
    expect(point.queryByRole("button", { name: /分享/ })).toBeNull();
    click("编辑点位 · 一号桌");
    click("移除点位");
    expect(screen.getByRole("dialog", { name: "移除点位？" })).toHaveTextContent("二维码和链接将失效");
    click("确认移除");
    expect(screen.getByText("待移除")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /分享点位/ })).toBeNull();
    click("撤销移除");
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({
      cards: [saved.cards[0], expect.objectContaining({ cardId: "", pointLabel: "前台" })],
    }));
    expect(screen.getByRole("button", { name: "分享点位 · 一号桌" })).toBeVisible();
  });
});
