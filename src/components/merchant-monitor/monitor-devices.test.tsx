/** 视频接入面板交互验证。只替换 HTTP 边界，不搜索真实设备，也不向媒体服务发送测试凭据。 */
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MonitorDeviceChannel, MonitorDeviceList } from "@/domain/monitor-devices";
import { MonitorDevices } from "./monitor-devices";

const request = vi.fn<typeof fetch>();
const onChanged = vi.fn(), onClose = vi.fn(), onLocked = vi.fn();
const original = { showModal: HTMLDialogElement.prototype.showModal, close: HTMLDialogElement.prototype.close };
const channel: MonitorDeviceChannel = {
  id: "one", key: "key1", label: "入口", codec: "h264", width: 1280, height: 720, fps: 20,
  hasSub: true, status: "ready",
};
const list: MonitorDeviceList = {
  version: 5, canShare: true, devices: [{ id: "device", name: "录像机", host: "192.168.1.20", kind: "onvif", channels: [channel] }],
};
const discovered = { host: "192.168.1.20", name: "前厅录像机", port: 80, path: "/onvif", uuid: "endpoint", https: false };
const connection = {
  name: "前厅录像机", ticket: "current-ticket", channels: [
    { key: "key1", label: "入口", hasSub: true, added: false },
    { key: "key2", label: "大厅", hasSub: false, added: false },
  ],
};

beforeEach(/** 模拟原生模态框并隔离请求。 */ (): void => {
  HTMLDialogElement.prototype.showModal = /** 模拟浏览器打开顶层对话框。 */ function (): void { this.open = true; };
  HTMLDialogElement.prototype.close = /** 模拟关闭对话框。 */ function (): void { this.open = false; };
  vi.stubGlobal("fetch", request.mockReset());
  onChanged.mockReset();
  onClose.mockReset();
  onLocked.mockReset();
});

afterEach(/** 释放测试对话框及 HTTP 替身。 */ (): void => {
  cleanup();
  Object.assign(HTMLDialogElement.prototype, original);
  vi.unstubAllGlobals();
});

/** 触发一次单店接入清单读取。 */
async function open(response: Response = Response.json({ ...list, devices: [] })): Promise<void> {
  request.mockResolvedValueOnce(response);
  await act(/** 让首次读取完成。 */ async (): Promise<void> => {
    render(<StrictMode><MonitorDevices shopId="main" shopName="门店" onChanged={onChanged} onClose={onClose} onLocked={onLocked} /></StrictMode>);
  });
}

/** 点击真实按钮，等待本轮异步回执。 */
async function click(name: string | RegExp): Promise<void> {
  await act(/** 保证提交与状态更新在同一轮。 */ async (): Promise<void> => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

/** 查看本次请求体，断言通道编号和授权边界。 */
function submitted(): unknown {
  return JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body));
}

/** 编辑未广播到其他页面的临时输入。 */
function fill(name: string, value: string): void {
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
}

it("空站点等待明确发现，连接后才列出通道，预览不代替确认且不默认共享", async () => {
  await open();
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0][0]).toBe("/api/merchant/shops/main/monitor/devices");
  expect(request.mock.calls[0][1]).toMatchObject({ method: "GET", cache: "no-store" });
  request.mockResolvedValueOnce(Response.json({ candidates: [discovered] }));
  await click("搜索局域网设备");
  expect(submitted()).toEqual({ action: "discover" });
  await click(/前厅录像机/);
  fill("用户名", "reader");
  fill("密码", "one-time");
  request.mockResolvedValueOnce(Response.json(connection));
  await click("连接设备");
  expect(submitted()).toEqual({
    action: "connect", host: discovered.host, kind: "onvif", username: "reader", password: "one-time",
    port: 80, path: "/onvif", uuid: "endpoint", https: false,
  });
  expect(screen.queryByLabelText("密码")).toBeNull();
  expect(screen.getByRole("button", { name: "确认接入" })).toBeDisabled();
  request.mockResolvedValueOnce(Response.json({ image: "data:image/jpeg;base64,YWJj" }));
  await click("预览入口");
  expect(submitted()).toEqual({ action: "preview", ticket: connection.ticket, key: "key1" });
  expect(screen.getByRole("img", { name: "入口预览画面" })).toBeVisible();
  expect(onChanged).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("checkbox", { name: "入口" }));
  request.mockResolvedValueOnce(Response.json(list));
  await click("确认接入");
  expect(submitted()).toEqual({ action: "add", ticket: connection.ticket, version: 5, keys: ["key1"] });
  expect(screen.getByText("已接入 1 个通道")).toBeVisible();
  expect(onChanged).toHaveBeenCalledOnce();
});

it("手动 RTSP 拒绝内嵌账号，容许无密码，单通道自动勾选并阻止重复写入", async () => {
  await open();
  await click("手动添加");
  fill("设备地址", "192.168.700.20");
  fill("密码", "one-time");
  await click("连接设备");
  expect(screen.getByRole("alert")).toHaveTextContent("IPv4");
  await click("RTSP");
  expect(screen.getByLabelText("密码")).toHaveValue("");
  fill("主码流地址", "rtsp://user:password@192.168.1.20/main");
  await click("连接设备");
  expect(screen.getByRole("alert")).toHaveTextContent("不含账号");
  expect(request).toHaveBeenCalledOnce();
  fill("主码流地址", "rtsp://192.168.1.20/main");
  fill("子码流地址", "rtsp://192.168.1.20/sub");
  request.mockResolvedValueOnce(Response.json({ ...connection, channels: connection.channels.slice(0, 1) }));
  await click("连接设备");
  expect(submitted()).toMatchObject({ kind: "rtsp", main: "rtsp://192.168.1.20/main", sub: "rtsp://192.168.1.20/sub", password: "" });
  expect(screen.getByRole("checkbox", { name: "入口" })).toBeChecked();
  const pending = Promise.withResolvers<Response>();
  request.mockReturnValueOnce(pending.promise);
  await click("确认接入");
  expect(screen.getByRole("button", { name: "关闭视频接入" })).toBeDisabled();
  expect(screen.getByRole("button", { name: /正在验证通道/ })).toBeDisabled();
  await act(/** 模拟另一个浏览器抢先更新。 */ async (): Promise<void> => {
    pending.resolve(Response.json({ error: "设备已更新" }, { status: 409 }));
  });
  expect(screen.getByRole("alert")).toHaveTextContent("设备已更新");
  expect(screen.getByRole("button", { name: "确认接入" })).toBeDisabled();
  request.mockResolvedValueOnce(Response.json(list));
  await click("刷新清单");
  expect(request.mock.calls.at(-1)?.[1]?.method).toBe("GET");
  expect(onChanged).not.toHaveBeenCalled();
});

it("首次未绑定时无发现和连接权限，登录失效后撤销会话", async () => {
  await open(Response.json({ error: "本店未绑定" }, { status: 403 }));
  expect(screen.getByRole("alert")).toHaveTextContent("本店未绑定");
  expect(screen.queryByText("手动添加")).toBeNull();
  expect(screen.queryByText("搜索局域网设备")).toBeNull();
  request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await click("重试");
  expect(onLocked).toHaveBeenCalledWith(401);
});

it("边缘主机切换绑定后不再显示当前设备或允许沿用旧结果操作", async () => {
  await open(Response.json(list));
  request.mockResolvedValueOnce(Response.json({ error: "已解绑" }, { status: 403 }));
  await click("刷新清单");
  expect(screen.getByRole("alert")).toHaveTextContent("已解绑");
  expect(screen.queryByText("录像机")).toBeNull();
  expect(screen.queryByRole("button", { name: "重新授权" })).toBeNull();
  expect(screen.queryByRole("button", { name: "添加设备" })).toBeNull();
});

it("重新授权保留已有通道，不提交未勾选的新通道，移除最后一路明确提示并需确认", async () => {
  await open(Response.json(list));
  await click("重新授权");
  fill("密码", "new-password");
  request.mockResolvedValueOnce(Response.json({ ...connection, channels: [{ ...connection.channels[0], added: true }, connection.channels[1]] }));
  await click("连接设备");
  expect(submitted()).toEqual({ action: "connect", deviceId: "device", kind: "onvif", username: "", password: "new-password" });
  expect(screen.queryByText("大厅")).toBeNull();
  request.mockResolvedValueOnce(Response.json({ ...list, version: 6 }));
  await click("确认更新授权");
  expect(submitted()).toMatchObject({ action: "add", version: 5, keys: [] });
  await click("移除");
  expect(screen.getByText(/最后一个通道/)).toBeVisible();
  expect(request).toHaveBeenCalledTimes(3);
  request.mockResolvedValueOnce(Response.json({ version: 7, canShare: false, devices: [] }));
  await click("确认移除");
  expect(submitted()).toEqual({ action: "remove", id: "one", version: 6 });
  expect(screen.queryByText("录像机")).toBeNull();
  expect(onChanged).toHaveBeenCalledTimes(2);
});

it("同台录像机新增通道不能重复选择已接入项，预览无法加载第三方地址", async () => {
  await open(Response.json(list));
  await click("添加通道");
  request.mockResolvedValueOnce(Response.json({ ...connection, channels: [{ ...connection.channels[0], added: true }, connection.channels[1]] }));
  await click("连接设备");
  expect(screen.getByRole("checkbox", { name: "入口" })).toBeDisabled();
  expect(screen.getByRole("checkbox", { name: "大厅" })).toBeChecked();
  request.mockResolvedValueOnce(Response.json({ image: "https://example.invalid/image.jpg" }));
  await click("预览大厅");
  expect(screen.queryByRole("img")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("预览");
  request.mockResolvedValueOnce(Response.json(list));
  await click("确认接入");
  expect(submitted()).toMatchObject({ action: "add", keys: ["key2"] });
});

it("大规模录像机每次最多勾选八路，取消后允许改选其他通道", async () => {
  await open();
  await click("手动添加");
  fill("设备地址", "192.168.1.20");
  const channels = Array.from({ length: 9 }, /** 构造九路独立的主码流。 */ (_, index) => ({
    key: String(index), label: "机位 " + (index + 1), hasSub: false, added: false,
  }));
  request.mockResolvedValueOnce(Response.json({ ...connection, channels }));
  await click("连接设备");
  const boxes = screen.getAllByRole("checkbox");
  for (const box of boxes.slice(0, 8)) fireEvent.click(box);
  expect(boxes[8]).toBeDisabled();
  fireEvent.click(boxes[0]);
  expect(boxes[8]).toBeEnabled();
  fireEvent.click(boxes[8]);
  request.mockResolvedValueOnce(Response.json(list));
  await click("确认接入");
  expect(submitted()).toMatchObject({ action: "add", keys: ["1", "2", "3", "4", "5", "6", "7", "8"] });
});

it("共享只提交指定的读者地址，禁用新共享时仍可撤销，停用与启用分别确认", async () => {
  await open(Response.json(list));
  await click("局域网共享");
  expect(screen.getByRole("button", { name: "开启共享" })).toBeDisabled();
  fill("允许访问的 IP", "192.168.1.0/24");
  await click("开启共享");
  expect(screen.getByRole("alert")).toHaveTextContent("单个 IPv4");
  expect(request).toHaveBeenCalledOnce();
  fill("允许访问的 IP", "192.168.1.30");
  const share = { reader: "192.168.1.30", h264: "rtsp://192.168.1.10/live", onvif: "http://192.168.1.10:18081" };
  const device = list.devices[0];
  request.mockResolvedValueOnce(Response.json({ ...list, version: 6, canShare: false,
    devices: [{ ...device, channels: [{ ...channel, share }] }] }));
  await click("开启共享");
  expect(submitted()).toEqual({ action: "share", version: 5, id: "one", reader: "192.168.1.30" });
  expect(screen.getByRole("button", { name: "复制 RTSP H.264" })).toBeVisible();
  await click("返回上一步");
  await click("局域网共享");
  expect(screen.getByText(share.h264)).toBeVisible();
  expect(screen.queryByRole("button", { name: "更新共享" })).toBeNull();
  request.mockResolvedValueOnce(Response.json({ ...list, version: 7 }));
  await click("关闭共享");
  expect(submitted()).toEqual({ action: "share", version: 6, id: "one", reader: "" });
  await click("停用");
  request.mockResolvedValueOnce(Response.json({ ...list, version: 8,
    devices: [{ ...device, channels: [{ ...channel, status: "disabled" }] }] }));
  await click("确认停用");
  expect(submitted()).toEqual({ action: "disable", version: 7, id: "one" });
  expect(within(screen.getByRole("group", { name: "入口" })).queryByRole("button", { name: "局域网共享" })).toBeNull();
  await click("启用");
  request.mockResolvedValueOnce(Response.json({ ...list, version: 9 }));
  await click("确认启用");
  expect(submitted()).toEqual({ action: "enable", version: 8, id: "one" });
});

it("返回时取消等待中的连接，迟到授权不覆盖手动添加页", async () => {
  await open();
  await click("手动添加");
  fill("设备地址", "192.168.1.30");
  const pending = Promise.withResolvers<Response>();
  request.mockReturnValueOnce(pending.promise);
  await click("连接设备");
  expect(submitted()).toMatchObject({ host: "192.168.1.30", kind: "onvif", port: 80, https: false });
  const signal = request.mock.calls.at(-1)?.[1]?.signal;
  await click("返回上一步");
  expect(signal?.aborted).toBe(true);
  await act(/** 模拟已取消授权的迟到响应。 */ async (): Promise<void> => { pending.resolve(Response.json(connection)); });
  expect(screen.getByRole("button", { name: "手动添加" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "确认接入" })).toBeNull();
});
