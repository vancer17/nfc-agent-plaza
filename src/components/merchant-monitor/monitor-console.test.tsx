/** 监控台会话、视频源同步与布局测试。替换网络和播放器，只运行组件交互与模拟时钟。 */
import { StrictMode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MonitorCamera, MonitorConfig, MonitorLayout } from "@/domain/monitor";
import { MonitorConsole } from "./monitor-console";

const redirectToLogin = vi.hoisted(() => vi.fn());
vi.mock("@/components/auth/session", () => ({ redirectToLogin }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

vi.mock("./camera-player", () => ({
  /** 由实际挂载的播放器反映预览状态，不创建媒体连接。 */
  CameraPlayer: ({ camera }: { camera: MonitorCamera }) => <span>{camera.name}预览</span>,
}));

const request = vi.fn<typeof fetch>();
const draftKey = "monitor-layout:console";

/** 用可控制的定时器验证清单轮询与会话撤销。 */
beforeEach(() => {
  redirectToLogin.mockClear();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", request.mockReset());
});

/** 释放测试时钟及替身，避免污染其他组件测试。 */
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessionStorage.removeItem(draftKey);
});

/** 按指定版本构造一台可见机位，用名称区分不同响应。 */
function snapshot(version: number, layout: MonitorLayout = 1, name = `机位${version}`, multiple = false): Response {
  const config: MonitorConfig = {
    version, layout, order: ["one"],
    cameras: [{ id: "one", name, sourceId: "door", group: "入口", enabled: true }],
  };
  const tree = { version: 0, groups: [], devices: [{ id: "one", name, groupId: null, hidden: false }] };
  const sources = [{ id: "door", label: "入口", hasSub: false }];
  if (multiple) {
    config.order.push("two");
    config.cameras.push({ ...config.cameras[0], id: "two", sourceId: "hall", name: "大厅" });
    tree.devices.push({ ...tree.devices[0], id: "two", name: "大厅" });
    sources.push({ id: "hall", label: "大厅", hasSub: false });
  }
  return Response.json({ config, tree, sources });
}

/** 严格模式额外执行一次挂载检查，也应只发送一个初始化请求。 */
async function open(shops = [{ id: "shop", name: "门店" }]): Promise<void> {
  await act(/** 按单店范围初始化监控台。 */ async () => {
    render(<StrictMode><MonitorConsole draftKey={draftKey} shops={shops} shopId="shop" /></StrictMode>);
  });
}

/** 推进计时器并等待异步响应及界面提交完成。 */
async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

/** 通过可访问名称触发按钮，并等待可能的保存回调。 */
async function click(name: string): Promise<void> {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
}

it("多店时始终只有一个标题和门店筛选器，监控操作不提交门店表单", async () => {
  request.mockResolvedValueOnce(snapshot(1)).mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(snapshot(1));
  function heading() {
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("门店监控");
    const select = screen.getByRole("combobox", { name: "门店范围" });
    expect(screen.getByRole("option", { name: "所有门店" })).toBeInTheDocument();
    expect(select).toHaveValue("shop");
    expect(select.closest("form")).toHaveAttribute("action", "/merchant/monitor");
    expect(screen.queryByRole("button", { name: "工作台导航" })).not.toBeInTheDocument();
  }
  await open([{ id: "shop", name: "门店" }, { id: "other", name: "分店" }]);
  heading();
  expect(screen.getByRole("button", { name: "更多操作" }).closest("form")).toBeNull();
  await click("更多操作");
  expect(screen.queryByRole("button", { name: "锁定监控", hidden: true })).not.toBeInTheDocument();
  await advance(30000);
  heading();
  expect(screen.queryByText("锁定监控")).not.toBeInTheDocument();
  await advance(30000);
  heading();
});

it("首次请求只发一次，连续失败后仍每 30 秒校验并自动恢复预览", async () => {
  request.mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(snapshot(1));
  await open();
  expect(screen.getByText("暂时无法查看监控")).toBeVisible();
  expect(screen.getByRole("combobox")).toHaveValue("shop");
  expect(screen.queryByText(/门店 ID/)).not.toBeInTheDocument();
  await advance(29999);
  expect(request).toHaveBeenCalledOnce();
  await advance(1);
  expect(request).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "添加设备" })).toBeVisible();
  await advance(30000);
  expect(screen.getByText("机位1预览")).toBeVisible();
  expect(screen.queryByRole("button", { name: "添加设备" })).toBeNull();
  expect(screen.getByRole("combobox")).toHaveValue("shop");
  expect(request).toHaveBeenCalledTimes(3);
});

it("跨店总览不提供添加入口，也不读取单店设备清单", async () => {
  request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await act(/** 初始未绑定时保持在门店总览。 */ async (): Promise<void> => {
    render(<MonitorConsole draftKey={draftKey} shops={[{ id: "shop", name: "门店" }, { id: "other", name: "分店" }]} />);
  });
  expect(screen.getByText("暂时无法查看监控")).toBeVisible();
  expect(screen.queryByRole("button", { name: "添加设备" })).toBeNull();
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0][0]).toBe("/api/merchant/monitor");
});

it("登录过期时取消保存并跳转，迟到响应无法恢复预览", async () => {
  const pending = Promise.withResolvers<Response>();
  request.mockResolvedValueOnce(snapshot(1, 2, undefined, true)).mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  await open();
  expect(request).toHaveBeenCalledOnce();
  await click("四宫格");
  expect(sessionStorage.getItem(draftKey)).not.toBeNull();
  await click("保存布局");
  expect(request.mock.calls[1][1]?.method).toBe("PUT");
  await advance(30000);
  expect(sessionStorage.getItem(draftKey)).toBeNull();
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  expect(screen.queryByText("机位1预览")).not.toBeInTheDocument();
  await advance(60000);
  expect(request).toHaveBeenCalledTimes(3);
  expect(redirectToLogin).toHaveBeenCalledOnce();
  expect(screen.queryByLabelText("监控访问码")).toBeNull();
  await act(async () => { pending.resolve(snapshot(3)); });
  expect(screen.queryByText("机位3预览")).toBeNull();
});

it("已保存的分屏不被稍后返回的旧轮询覆盖，也不会触发额外校验请求", async () => {
  const poll = Promise.withResolvers<Response>();
  request.mockResolvedValueOnce(snapshot(1, 2, undefined, true)).mockReturnValueOnce(poll.promise)
    .mockResolvedValueOnce(snapshot(2, 4, undefined, true));
  await open();
  await advance(30000);
  await click("四宫格");
  await click("保存布局");
  await act(async () => { poll.resolve(snapshot(1)); });
  expect(screen.getByRole("button", { name: "四宫格" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByText("机位2预览")).toBeVisible();
  expect(request).toHaveBeenCalledTimes(3);
});

it("视频源接入后自动铺屏，同版清单更名时复用播放器且不触发额外请求", async () => {
  const empty = { version: 1, layout: 2, order: [], cameras: [] };
  request.mockResolvedValueOnce(Response.json({ config: empty, tree: { version: 0, groups: [], devices: [] }, sources: [] }))
    .mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(snapshot(1, 1, "前厅"));
  await open();
  expect(screen.getByRole("heading", { name: "等待摄像头接入" })).toBeVisible();
  await advance(30000);
  const player = screen.getByText("机位1预览");
  expect(player).toBeVisible();
  expect(screen.getByRole("button", { name: "设备管理" })).toBeVisible();
  await advance(30000);
  expect(screen.getByText("前厅预览")).toBe(player);
  expect(request).toHaveBeenCalledTimes(3);
});

it("离线和远端更新均保留分屏草稿，保存内容仅含布局字段", async () => {
  request.mockResolvedValueOnce(snapshot(1, 2, undefined, true)).mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(snapshot(2, 2, undefined, true)).mockResolvedValueOnce(Response.json({ error: "版本冲突" }, { status: 409 }));
  await open();
  await click("四宫格");
  await advance(30000);
  expect(screen.queryByText("机位1预览")).not.toBeInTheDocument();
  await advance(30000);
  expect(screen.getByRole("button", { name: "四宫格" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByText(/其他终端更新了布局/)).toBeVisible();
  await click("保存布局");
  expect(screen.getByText("版本冲突")).toBeVisible();
  expect(JSON.parse(String(request.mock.calls[3][1]?.body))).toEqual({
    version: 2, layout: 4, order: ["one", "two"],
  });
  await click("还原布局");
  expect(screen.getByText("机位2预览")).toBeVisible();
});

it.each([401, 403, 404])("校验返回 %i 时立即撤下预览并停止轮询", async status => {
  request.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(new Response(null, { status }));
  await open();
  await advance(30000);
  expect(screen.queryByText("机位1预览")).not.toBeInTheDocument();
  expect(screen.getByText(status === 401 ? "登录已失效，正在前往登录页。" :
    status === 403 ? "没有查看监控的权限。" : "找不到可管理的门店。")).toBeVisible();
  expect(redirectToLogin).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
  await advance(60000);
  expect(request).toHaveBeenCalledTimes(2);
});

it("轮询失败时不展示锁定入口，手动重连不会注销当前会话", async () => {
  request.mockResolvedValueOnce(snapshot(1)).mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(snapshot(2));
  await open();
  await advance(30000);
  expect(screen.queryByRole("button", { name: "锁定监控" })).not.toBeInTheDocument();
  await click("重新连接");
  expect(screen.getByText("机位2预览")).toBeVisible();
  expect(request.mock.calls.some(([, options]) => options?.method === "DELETE")).toBe(false);
});

it("设备树保存后迟到的旧轮询不能回退名称、重新挂载视频或写入布局", async () => {
  const dialog = HTMLDialogElement.prototype;
  const { showModal, close } = dialog;
  dialog.showModal = function () { this.open = true; };
  dialog.close = function () { this.open = false; };
  try {
    const poll = Promise.withResolvers<Response>();
    const saved = { version: 1, groups: [], devices: [{ id: "one", name: "正门", hidden: false, groupId: null }] };
    request.mockResolvedValueOnce(snapshot(1)).mockReturnValueOnce(poll.promise)
      .mockResolvedValueOnce(Response.json({ tree: saved }));
    await open();
    const player = screen.getByText("机位1预览");
    await advance(30000);
    await click("设备管理");
    fireEvent.change(screen.getByLabelText("设备 1 名称"), { target: { value: "正门" } });
    await click("保存");
    expect(request.mock.calls[2][0]).toBe("/api/merchant/shops/shop/monitor/tree");
    expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({ ...saved, version: 0 });
    await act(async () => { poll.resolve(snapshot(1)); });
    expect(screen.getByText("正门预览")).toBe(player);
    expect(request).toHaveBeenCalledTimes(3);
  } finally {
    Object.assign(dialog, { showModal, close });
  }
});

it("所有门店读写独立布局，门店设置保持单店入口，临时缺失不影响其他画面", async () => {
  const shops = [{ id: "a", name: "一店" }, { id: "b", name: "二店" }, { id: "c", name: "三店" }];
  const cameras = ["a", "b"].map(id => ({
    id: id + ":cam", sourceId: id + ":src", name: "摄像头 01", group: "", enabled: true,
  }));
  const config = { version: 0, layout: 2, order: cameras.map(c => c.id), cameras };
  const tree = { version: 0, groups: shops.map(shop => ({ ...shop, parentId: null })),
    devices: cameras.map(c => ({ id: c.id, name: c.name, groupId: c.id.split(":")[0], hidden: false, number: 1 })) };
  const sources = cameras.map(c => ({ id: c.sourceId, label: c.name, hasSub: false }));
  const wall = { config, tree, sources, unavailableShops: ["c"] };
  request.mockResolvedValueOnce(Response.json(wall))
    .mockResolvedValueOnce(Response.json({ ...wall, unavailableShops: [] }))
    .mockResolvedValueOnce(Response.json({ ...wall, unavailableShops: [], config: { ...config, layout: 4, version: 1 } }));
  await act(/** 混合墙使用独立于单店的布局草稿键。 */ async () => {
    render(<MonitorConsole draftKey={draftKey} shops={shops} />);
  });
  expect(screen.getByRole("combobox", { name: "门店范围" })).toHaveValue("");
  expect(screen.getByText("暂时无法读取")).toBeVisible();
  expect(screen.getByText("一店 · 摄像头 01预览")).toBeVisible();
  expect(screen.getByText("二店 · 摄像头 01预览")).toBeVisible();
  expect(screen.queryByRole("link", { name: "三店设备管理" })).toBeNull();
  await advance(30000);
  expect(screen.getByRole("link", { name: "三店设备管理" })).toBeVisible();
  await click("四宫格");
  await click("保存布局");
  expect(request.mock.calls.map(([url]) => url)).toEqual(Array(3).fill("/api/merchant/monitor"));
  expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({ layout: 4, version: 0, order: config.order });
});
