/** 监控台会话、视频源同步与布局测试。替换网络和播放器，只运行组件交互与模拟时钟。 */
import { StrictMode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MonitorCamera, MonitorConfig, MonitorLayout } from "@/domain/monitor";
import { MonitorConsole } from "./monitor-console";

vi.mock("./camera-player", () => ({
  /** 由实际挂载的播放器反映预览状态，不创建媒体连接。 */
  CameraPlayer: ({ camera }: { camera: MonitorCamera }) => <span>{camera.name}预览</span>,
}));

const request = vi.fn<typeof fetch>();

/** 用可控制的定时器验证清单轮询与会话撤销。 */
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", request.mockReset());
});

/** 释放测试时钟及替身，避免污染其他组件测试。 */
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 按指定版本构造一台可见机位，用名称区分不同响应。 */
function snapshot(version: number, layout: MonitorLayout = 1, name = `机位${version}`): Response {
  const config: MonitorConfig = {
    version, layout, order: ["one"],
    cameras: [{ id: "one", name, sourceId: "door", group: "入口", enabled: true }],
  };
  return Response.json({ config, sources: [{ id: "door", label: "入口", hasSub: false }] });
}

/** 严格模式额外执行一次挂载检查，也应只发送一个初始化请求。 */
async function open(): Promise<void> {
  await act(async () => { render(<StrictMode><MonitorConsole shopId="shop" /></StrictMode>); });
}

/** 推进计时器并等待异步响应及界面提交完成。 */
async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

/** 通过可访问名称触发按钮，并等待可能的保存回调。 */
async function click(name: string): Promise<void> {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
}

it("首次请求只发一次，连续失败后仍每 30 秒校验并自动恢复预览", async () => {
  request.mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(snapshot(1));
  await open();
  expect(screen.getByText("暂时无法查看监控")).toBeVisible();
  await advance(29999);
  expect(request).toHaveBeenCalledOnce();
  await advance(1);
  expect(request).toHaveBeenCalledTimes(2);
  await advance(30000);
  expect(screen.getByText("机位1预览")).toBeVisible();
  expect(request).toHaveBeenCalledTimes(3);
});

it("锁定取消保存，旧会话的迟到响应无法恢复预览或覆盖新会话", async () => {
  const pending = Promise.withResolvers<Response>();
  request.mockResolvedValueOnce(snapshot(1)).mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(new Response()).mockResolvedValueOnce(new Response()).mockResolvedValueOnce(snapshot(2));
  await open();
  expect(request).toHaveBeenCalledOnce();
  await click("四宫格");
  await click("保存布局");
  expect(request.mock.calls[1][1]?.method).toBe("PUT");
  await click("锁定监控");
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  expect(screen.queryByText("机位1预览")).not.toBeInTheDocument();
  await advance(60000);
  expect(request).toHaveBeenCalledTimes(3);
  fireEvent.change(screen.getByLabelText("监控访问码"), { target: { value: "test" } });
  await click("解锁");
  expect(screen.getByText("机位2预览")).toBeVisible();
  await act(async () => { pending.resolve(snapshot(3)); });
  expect(screen.getByText("机位2预览")).toBeVisible();
});

it("已保存的分屏不被稍后返回的旧轮询覆盖，也不会触发额外校验请求", async () => {
  const poll = Promise.withResolvers<Response>();
  request.mockResolvedValueOnce(snapshot(1)).mockReturnValueOnce(poll.promise).mockResolvedValueOnce(snapshot(2, 4));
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
  request.mockResolvedValueOnce(Response.json({ config: empty, sources: [] }))
    .mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(snapshot(1, 1, "前厅"));
  await open();
  expect(screen.getByText("等待视频源接入")).toBeVisible();
  await advance(30000);
  const player = screen.getByText("机位1预览");
  expect(player).toBeVisible();
  expect(screen.queryByRole("button", { name: "设备管理" })).not.toBeInTheDocument();
  await advance(30000);
  expect(screen.getByText("前厅预览")).toBe(player);
  expect(request).toHaveBeenCalledTimes(3);
});

it("离线和远端更新均保留分屏草稿，保存内容仅含布局字段", async () => {
  request.mockResolvedValueOnce(snapshot(1)).mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(snapshot(2)).mockResolvedValueOnce(Response.json({ error: "版本冲突" }, { status: 409 }));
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
    version: 2, layout: 4, order: ["one"],
  });
  await click("还原布局");
  expect(screen.getByText("机位2预览")).toBeVisible();
});

it.each([401, 403, 404])("校验返回 %i 时立即撤下预览并停止轮询", async status => {
  request.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(new Response(null, { status }));
  await open();
  await advance(30000);
  expect(screen.queryByText("机位1预览")).not.toBeInTheDocument();
  expect(screen.getByText(status === 404 ? "找不到可管理的门店。" : "解锁门店监控")).toBeVisible();
  await advance(60000);
  expect(request).toHaveBeenCalledTimes(2);
});
