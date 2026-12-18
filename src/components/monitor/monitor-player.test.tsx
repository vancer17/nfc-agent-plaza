/** 单窗的低帧率、撤权、迟到响应和手动定格。虚拟时钟只驱动浏览器，不启动边缘采集。 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { MonitorPlayer } from "./monitor-player";

const context = { drawImage: vi.fn(), clearRect: vi.fn() };
let calls: number, heats: number, status: number;

/** 用模拟帧保持浏览器协议与真实预览一致，第一帧和每第五次轮询得到新图像。 */
async function fixture(path: string): Promise<Response> {
  if (path.includes("/heat?")) {
    heats++;
    return Response.json({
      start: 0,
      end: 900,
      width: 34,
      height: 20,
      values: [],
      coverage: 1,
      reference: null,
      status: "empty",
      blocked: [],
      exclude: [],
    });
  }
  calls++;
  if (status || calls % 5 !== 1) return new Response(null, { status: status || 204 });
  return new Response("bitmap", {
    headers: {
      "X-Source-Width": "1280",
      "X-Source-Height": "720",
      "X-Frame-Age": "0",
      "X-Frame-Cursor": "cycle." + calls,
    },
  });
}

/** 使用与视频墙相同的常规选中窗口参数。 */
function setup(): ComponentProps<typeof MonitorPlayer> {
  return {
    shopId: "one",
    channel: {
      id: "door",
      label: "入口",
      group: "",
      online: true,
      heatmap: true,
      version: "p1.1.0123456789abcdef",
    },
    metric: "dwell",
    period: "5m",
    range: "auto",
    opacity: 80,
    active: true,
    heat: true,
    onExpired: vi.fn(),
    onRefresh: vi.fn(),
  };
}

/** 逐批执行定时器并等待 React 提交本次状态变化。 */
async function tick(ms: number): Promise<void> {
  await act(
    /** 推进受控模拟时钟。 */ async () => {
      await vi.advanceTimersByTimeAsync(ms);
    },
  );
}

beforeEach(
  /** 不使用本机图片解码能力，观察每次实际绘图。 */
  () => {
    calls = heats = status = 0;
    vi.clearAllMocks();
    vi.useFakeTimers({ now: new Date(1800000000000) });
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context as unknown as CanvasRenderingContext2D,
    );
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ close: vi.fn() }));
    vi.stubGlobal("fetch", fixture);
  },
);

afterEach(
  /** 释放模拟的浏览器 API。 */
  () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  },
);

it("旧帧到期隐藏，低帧率恢复后同一时段只查询一次，断流时清除热度", /** 短时等帧保留隐藏网格，持续断流不保留任何图层。 */
async () => {
  render(<MonitorPlayer {...setup()} />);
  await tick(0);
  await tick(0);
  const canvas = screen.getByLabelText("入口 实时预览");
  expect(canvas).toBeVisible();
  expect(screen.getByRole("status", { name: "低帧率预览" })).toBeVisible();
  expect(heats).toBe(1);
  await tick(1020);
  expect(canvas).not.toBeVisible();
  expect(screen.queryByRole("status", { name: "低帧率预览" })).toBeNull();
  expect(screen.getByText(/无活动记录/)).not.toBeVisible();
  await tick(100);
  expect(canvas).toBeVisible();
  expect(heats).toBe(1);
  expect(context.drawImage).toHaveBeenCalledTimes(2);
  status = 204;
  await tick(1700);
  expect(screen.queryByText(/无活动记录/)).toBeNull();
  expect(canvas).not.toBeVisible();
});

it("单路权限变化时重读目录，配对失效才退出整店会话", /** 区分单路撤权和配对失效。 */
async () => {
  const props = setup();
  render(<MonitorPlayer {...props} />);
  await tick(0);
  status = 403;
  await tick(250);
  expect(props.onExpired).not.toHaveBeenCalled();
  expect(props.onRefresh).toHaveBeenCalledOnce();
  expect(screen.getByLabelText("入口 实时预览")).not.toBeVisible();
  status = 401;
  await tick(3000);
  expect(props.onExpired).toHaveBeenCalledOnce();
  const end = calls;
  await tick(4000);
  expect(calls).toBe(end);
});

it("取景定格持续验证新帧，不替换原画面，不请求热度", /** 定格期间即使收到新的遮挡画面，也仅更新帧龄。 */
async () => {
  const props = { ...setup(), install: true };
  const { rerender } = render(<MonitorPlayer {...props} />);
  await tick(0);
  rerender(<MonitorPlayer {...props} frozen />);
  await tick(1200);
  expect(screen.getByText(/已定格/)).toBeVisible();
  expect(context.drawImage).toHaveBeenCalledOnce();
  expect(heats).toBe(0);
  rerender(<MonitorPlayer {...props} />);
  await tick(1100);
  expect(screen.getByText(/实时取景/)).toBeVisible();
  expect(context.drawImage).toHaveBeenCalledTimes(2);
});
