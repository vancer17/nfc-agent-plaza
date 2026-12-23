/** 同帧订阅测试。模拟独立于浏览器时钟的采集时间、异步解码和后台切换。 */
import { StrictMode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AnalysisFrame } from "@/domain/monitor-analysis";
import { readAnalysisFrame, useAnalysisFrame } from "./use-analysis-frame";

const first: AnalysisFrame = {
  width: 1920, height: 1080, session: "a", at: 1735000124000, sequence: 8,
  image: "/9j/2Q==", tracks: [], stats: null, applied: null,
};
const second = { ...first, sequence: 9 };
const decode = vi.fn<() => Promise<void>>();

/** 推进订阅定时器，等待异步解码和 React 更新。 */
async function tick(ms = 0): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  decode.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("Image", class { decode = decode; });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("等待解码后整体切换，不并发请求，重复帧无法延长有效期，换会话后接受新编号", async () => {
  const pending = Promise.withResolvers<void>();
  decode.mockReturnValueOnce(pending.promise);
  const read = vi.fn().mockResolvedValue(first);
  const { result } = renderHook(() => useAnalysisFrame(read, 200), { wrapper: StrictMode });
  await tick(500);
  expect(read).toHaveBeenCalledTimes(1);
  expect(result.current.frame).toBeNull();
  pending.resolve();
  await tick();
  expect(result.current.frame).toEqual(first);
  await tick(2500);
  expect(decode).toHaveBeenCalledTimes(1);
  expect(result.current.frame).toBeNull();
  expect(result.current.error).toMatch(/过期/);
  const next = { ...second, session: "b", sequence: 1 };
  read.mockResolvedValue(next);
  await tick(100);
  expect(result.current).toEqual({ frame: next, reset: true, error: "" });
});

it("切到后台清除画面，丢弃迟到解码，返回时只启动一次新读取", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(second);
  const { result } = renderHook(() => useAnalysisFrame(read));
  await tick();
  expect(result.current.frame).toEqual(first);
  const pending = Promise.withResolvers<void>();
  decode.mockReturnValueOnce(pending.promise);
  await tick(320);
  hidden.mockReturnValue(true);
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(read.mock.calls[1][0].aborted).toBe(true);
  pending.resolve();
  await tick(5000);
  expect(result.current.frame).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
  hidden.mockReturnValue(false);
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await tick();
  expect(result.current.frame).toEqual(second);
  expect(read).toHaveBeenCalledTimes(3);
});

it("更换机位后立即隐藏旧结果，服务异常时停止显示并自动重试", async () => {
  const read = vi.fn().mockResolvedValue(first);
  const next = vi.fn().mockRejectedValueOnce(new TypeError("network")).mockResolvedValue(second);
  const { result, rerender } = renderHook(fn => useAnalysisFrame(fn), { initialProps: read });
  await tick();
  expect(result.current.frame).toEqual(first);
  rerender(next);
  expect(result.current.frame).toBeNull();
  expect(read.mock.calls[0][0].aborted).toBe(true);
  await tick();
  expect(result.current.error).toMatch(/连接中断/);
  await tick(3000);
  expect(result.current).toEqual({ frame: second, reset: false, error: "" });
});

it("监控权限失效触发锁定，已取消的旧请求不得锁定新的页面", async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 403 }))
    .mockResolvedValueOnce(Response.json({}, { status: 401 }));
  vi.stubGlobal("fetch", request);
  const controller = new AbortController();
  const lock = vi.fn();
  await expect(readAnalysisFrame("/cameras/front", { mode: "reference" }, controller.signal, lock)).rejects.toThrow();
  expect(lock).toHaveBeenCalledTimes(1);
  const late = readAnalysisFrame("/cameras/front", { mode: "reference" }, controller.signal, lock);
  controller.abort();
  await expect(late).rejects.toThrow();
  expect(lock).toHaveBeenCalledTimes(1);
});
