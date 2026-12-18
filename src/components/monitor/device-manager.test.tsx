/**
 * 门店设备管理交互边界。使用合成设备验证运行授权、机位代次、即时操作和标签草稿。
 * 浏览器只发送模拟接入码，服务端鉴权及实际绑定由各自集成用例验证。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { MonitorChannel } from "@/domain/monitor";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DeviceManager } from "./device-manager";

const request = vi.fn<typeof fetch>();
const mockDialog = !HTMLDialogElement.prototype.showModal;
const callbacks = { onClose: vi.fn(), onExpired: vi.fn(), onRefresh: vi.fn() };
const revision = "1".repeat(24);
const version = "p1.1.0123456789abcdef";
const base = { shop: "shop", channel: "front", version, revision };

/** 创建带有独立运行权限和版本的单台设备。 */
function camera(state: NonNullable<MonitorChannel["device"]>["state"] = "online"): MonitorChannel {
  return {
    id: "front", label: "门口", group: "", version, heatmap: true, online: state === "online",
    device: { state, revision, operate: true, lastSeen: state === "online" ? Date.now() : null, analysis: true },
  };
}

/** 使用按钮的可访问名称触发用户操作。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

beforeEach(/** 独立的授权回调、网络响应与模态弹窗。 */ (): void => {
  if (mockDialog) {
    HTMLDialogElement.prototype.showModal = /** 显示对话框。 */ function (): void { this.open = true; };
    HTMLDialogElement.prototype.close = /** 关闭对话框。 */ function (): void { this.open = false; };
  }
  for (const callback of Object.values(callbacks)) callback.mockClear();
  vi.stubGlobal("fetch", request.mockReset().mockResolvedValue(new Response(null, { status: 204 })));
});
afterEach(/** 还原浏览器内置对象。 */ (): void => {
  cleanup();
  if (mockDialog) {
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  }
  vi.unstubAllGlobals();
});

it("可管理标签的配对若缺少操作权限或修订，只能查看设备和维护标签",
  /** 操作权限与标签管理独立。 */
  (): void => {
    const device = camera();
    if (!device.device) throw new Error("缺少合成设备");
    device.device.operate = false;
    const view = render(<DeviceManager {...callbacks} shopId="shop" channels={[device]} />);
    expect(screen.getByText("在线")).toBeVisible();
    expect(screen.getByText(/上次在线/)).toBeVisible();
    expect(screen.getByLabelText("设备名称")).toBeEnabled();
    expect(screen.queryByRole("button", { name: /停用设备|重连|更新授权|分析|移除设备/ })).toBeNull();
    device.device.operate = true;
    delete device.device.revision;
    view.rerender(<DeviceManager {...callbacks} shopId="shop" channels={[device]} />);
    expect(screen.queryByRole("button", { name: "移除设备 门口" })).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

it("停用和移除必须确认，拒绝把旧确认应用到新修订，停用后只能先启用再重连",
  /** 每次刷新按当前状态更新可用动作，同时保留未保存的分组。 */
  async (): Promise<void> => {
    const view = render(<DeviceManager {...callbacks} shopId="shop" channels={[camera()]} />);
    fireEvent.change(screen.getByLabelText("分组"), { target: { value: "大堂" } });
    click("移除设备 门口");
    click("返回列表");
    click("停用设备 门口");
    expect(request).not.toHaveBeenCalled();
    click("确认停用");
    await screen.findByRole("status");
    expect(request).toHaveBeenCalledWith("/api/monitor/device", expect.objectContaining({
      method: "POST", body: JSON.stringify({ ...base, action: "disable" }),
    }));
    expect(callbacks.onRefresh).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("分组")).toHaveValue("大堂");
    view.rerender(<DeviceManager {...callbacks} shopId="shop" channels={[camera("disabled")]} />);
    expect(screen.getByRole("button", { name: "启用设备 门口" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /重连|客流分析/ })).toBeNull();
    click("移除设备 门口");
    const changed = camera();
    if (changed.device) changed.device.revision = "2".repeat(24);
    view.rerender(<DeviceManager {...callbacks} shopId="shop" channels={[changed]} />);
    expect(screen.getByRole("alert")).toHaveTextContent("设备信息已变化");
    expect(screen.queryByRole("button", { name: "确认移除" })).toBeNull();
    expect(request).toHaveBeenCalledOnce();
    click("返回列表");
    click("移除设备 门口");
    click("确认移除");
    await screen.findByRole("status");
    expect(request.mock.calls[1][1]?.body).toBe(JSON.stringify({ ...base, revision: "2".repeat(24), action: "remove" }));
  });

it("添加和更新授权只提交一次网关接入码，拒绝不完整或失效的接入码并清空输入",
  /** 接入码不保存在表单草稿、地址或后续标签请求中。 */
  async (): Promise<void> => {
    const view = render(<DeviceManager {...callbacks} shopId="shop" channels={[camera("unbound")]} />);
    expect(screen.queryByRole("button", { name: /停用|重连|客流分析|移除/ })).toBeNull();
    click("添加设备 门口");
    const field = screen.getByLabelText("接入码");
    fireEvent.change(field, { target: { value: "too-short" } });
    click("确认添加");
    expect(request).not.toHaveBeenCalled();
    expect(field).toHaveValue("");
    const testCode = "Test_-".repeat(4);
    request.mockResolvedValueOnce(new Response(null, { status: 409 }));
    fireEvent.change(field, { target: { value: testCode } });
    click("确认添加");
    await waitFor(/** 等待明确的网关拒绝。 */ (): void => {
      expect(screen.getByRole("alert")).toHaveTextContent("接入码无效");
    });
    expect(request).toHaveBeenCalledWith("/api/monitor/device", expect.objectContaining({
      method: "POST", body: JSON.stringify({ ...base, action: "activate", code: testCode }),
      cache: "no-store", redirect: "error",
    }));
    expect(field).toHaveValue("");
    expect(callbacks.onExpired).not.toHaveBeenCalled();
    click("返回列表");
    view.rerender(<DeviceManager {...callbacks} shopId="shop" channels={[camera("auth_required")]} />);
    click("更新授权 门口");
    expect(screen.getByLabelText("接入码")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("接入码"), { target: { value: testCode } });
    click("确认更新");
    await screen.findByRole("status");
    click("保存设置");
    await waitFor(/** 确认更新授权并未污染保存的标签参数。 */ (): void => {
      expect(callbacks.onClose).toHaveBeenCalledOnce();
    });
    expect(request.mock.calls[2][0]).toBe("/api/monitor/labels");
    expect(request.mock.calls[2][1]?.body).not.toContain(testCode);
  });

it("操作权限被拒绝时保留标签，配对过期才退出",
  /** 收到拒绝后不使用其他入口重新提交。 */
  async (): Promise<void> => {
    request.mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(new Response(null, { status: 401 }));
    render(<DeviceManager {...callbacks} shopId="shop" channels={[camera()]} />);
    click("暂停客流分析 门口");
    expect(await screen.findByRole("alert")).toHaveTextContent("当前授权不足");
    expect(request.mock.calls[0][1]?.body).toBe(JSON.stringify({ ...base, action: "pause" }));
    expect(callbacks.onExpired).not.toHaveBeenCalled();
    click("手动重连 门口");
    await waitFor(/** 等待撤权处理。 */ (): void => { expect(callbacks.onExpired).toHaveBeenCalledOnce(); });
    expect(request.mock.calls[1][1]?.body).toBe(JSON.stringify({ ...base, action: "reconnect" }));
    expect(request).toHaveBeenCalledTimes(2);
  });

it("仅有分析权限时隐藏标签和全部设备控制，保留可用的分析操作",
  /** 管理入口按登录账号可以执行的具体动作渲染。 */
  async (): Promise<void> => {
    const device = camera();
    if (!device.device) throw new Error("缺少合成设备");
    device.device.actions = ["analyze", "pause"];
    render(<DeviceManager {...callbacks} shopId="shop" canEdit={false} channels={[device]} />);
    expect(screen.queryByLabelText("设备名称")).toBeNull();
    expect(screen.queryByRole("button", { name: /停用设备|重连|更新授权|移除设备|保存设置/ })).toBeNull();
    click("暂停客流分析 门口");
    await screen.findByRole("status");
    expect(request).toHaveBeenCalledWith("/api/monitor/device", expect.objectContaining({
      body: JSON.stringify({ ...base, action: "pause" }),
    }));
  });
