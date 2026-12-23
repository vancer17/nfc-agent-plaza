/** 机位标定弹窗的会话测试。保留真实绘制器与分析视图，只模拟接口、图像解码和计时器。 */
import { StrictMode, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MonitorCamera } from "@/domain/monitor";
import type { AnalysisFrame } from "@/domain/monitor-analysis";
import type { MonitorRule, RuleSnapshot } from "@/domain/monitor-rules";
import { CalibrationDialog } from "./calibration-dialog";

const camera: MonitorCamera = { id: "one", name: "东门", group: "一层", sourceId: "front", enabled: true };
const path = "/api/merchant/shops/shop/monitor/cameras/one";
const line = { a: { x: .1, y: .5 }, b: { x: .9, y: .5 }, reverse: false };
const draft: MonitorRule = { width: 1280, height: 720, line, zones: [] };
const edited = { ...draft, line: { ...line, reverse: true } };
const previous = { version: 2, rule: { ...draft, line: { ...line, a: { x: .3, y: .4 } } } };
const initial: RuleSnapshot = {
  version: 3, draft, published: previous, active: { ...previous, at: 1735000123000 }, history: [previous],
};
const request = vi.fn<typeof fetch>();
const dialog = HTMLDialogElement.prototype;
const { showModal, close } = dialog;

/** 构造参考帧或指定确认版本的分析帧，画面内容无需真实 JPEG 解码。 */
function frame(sequence: number, version?: number): Response {
  const at = 1735000124000 + sequence * 320;
  const data: AnalysisFrame = {
    width: draft.width, height: draft.height, session: "demo", at, sequence, image: "/9j/2Q==", tracks: [],
    applied: version ? { version, at } : null,
    stats: sequence ? { entered: 1, exited: 0, people: [], zones: [] } : null,
  };
  return Response.json(data);
}

/** 模拟浏览器能力并预置首次读取的规则及参考帧。 */
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", request.mockReset().mockResolvedValueOnce(Response.json(initial)).mockResolvedValueOnce(frame(0)));
  vi.stubGlobal("Image", class {
    /** jsdom 不支持异步图像解码。 */
    async decode(): Promise<void> {}
  });
  dialog.showModal = function (): void { this.open = true; };
  dialog.close = function (): void { this.open = false; };
});

/** 还原时钟和弹窗实现，避免测试之间复用环境。 */
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.assign(dialog, { showModal, close });
});

/** 与监控台相同，关闭或失去权限后由父层卸载整个标定会话。 */
function Host() {
  const [open, setOpen] = useState(true);
  /** 释放当前弹窗及其全部请求。 */
  function dismiss(): void { setOpen(false); }
  return open && <CalibrationDialog shopId="shop" camera={camera} onClose={dismiss} onLocked={dismiss} />;
}

/** 严格模式下等待初始化请求和组件渲染完成。 */
async function open(): Promise<void> {
  await act(async () => { render(<StrictMode><Host /></StrictMode>); });
}

/** 触发实际按钮并等待该操作关联的异步界面更新。 */
async function click(name: string): Promise<void> {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
}

/** 仅推进弹窗轮询和过期计时，不依赖真实时间。 */
async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

/** 核对调用顺序及目标接口，以解析后的请求体断言版本和规则。 */
function body(index: number, endpoint = "analysis", method = "POST"): unknown {
  const [url, init] = request.mock.calls[index];
  expect([url, init?.method ?? "GET"]).toEqual([path + "/" + endpoint, method]);
  return init?.body ? JSON.parse(String(init.body)) : undefined;
}

it("读取草稿及参考帧后用本地修改试算，重试分配新会话且全程不写规则", async () => {
  request.mockResolvedValueOnce(frame(1)).mockResolvedValueOnce(frame(2)).mockResolvedValueOnce(frame(3));
  await open();
  expect(body(0, "rules", "GET")).toBeUndefined();
  expect(body(1)).toEqual({ mode: "reference" });
  expect(screen.getByLabelText("标定画面").querySelector("image")).toHaveAttribute("href", "data:image/jpeg;base64,/9j/2Q==");
  await click("反转方向");
  await click("草稿试算");
  const trial = body(2);
  expect(trial).toEqual({ mode: "trial", rule: edited, trialId: expect.any(String) });
  await advance(320);
  expect(body(3)).toEqual(trial);
  await click("重新试算");
  const restarted = body(4);
  expect(restarted).toEqual({ mode: "trial", rule: edited, trialId: expect.any(String) });
  expect(restarted).not.toEqual(trial);
  await click("返回标定");
  expect(screen.getByText("草稿尚未保存")).toBeVisible();
  await advance(5000);
  expect(request).toHaveBeenCalledTimes(5);
});

it("修改须先保存，发布后自动调试新版本，只有匹配的生效确认才能结束等待", async () => {
  const saved: RuleSnapshot = { ...initial, version: 4, draft: edited };
  const published = { version: 5, rule: edited };
  request.mockResolvedValueOnce(Response.json(saved))
    .mockResolvedValueOnce(Response.json({ ...saved, version: 5, published, history: [published, previous] }))
    .mockResolvedValueOnce(frame(1)).mockResolvedValueOnce(frame(2, 2)).mockResolvedValueOnce(frame(3, 5));
  await open();
  await click("反转方向");
  expect(screen.getByRole("button", { name: "发布规则" })).toBeDisabled();
  await click("保存草稿");
  expect(body(2, "rules", "PUT")).toEqual({ version: 3, rule: edited });
  expect(screen.getByRole("button", { name: "发布规则" })).toBeEnabled();
  await click("发布规则");
  expect(body(3, "rules")).toEqual({ version: 4 });
  expect(body(4)).toEqual({ mode: "published", version: 5 });
  expect(screen.getByRole("button", { name: "发布版调试" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByText(/v5 等待生效/)).toBeVisible();
  await advance(320);
  expect(screen.getByText(/v5 等待生效/)).toBeVisible();
  await advance(320);
  expect(screen.getByText(/v5 已生效/)).toBeVisible();
});

it("过期时隐藏旧统计，关闭弹窗会取消正在等待的帧且迟到响应不能重新开启轮询", async () => {
  const pending = Promise.withResolvers<Response>();
  request.mockResolvedValueOnce(frame(1, 2)).mockReturnValueOnce(pending.promise);
  await open();
  await click("发布版调试");
  expect(screen.getByLabelText("同帧统计")).toBeVisible();
  await advance(2600);
  expect(screen.queryByLabelText("同帧统计")).not.toBeInTheDocument();
  expect(screen.getByText(/分析帧已过期/)).toBeVisible();
  const signal = request.mock.calls[3][1]?.signal;
  expect(signal?.aborted).toBe(false);
  await click("关闭标定");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(signal?.aborted).toBe(true);
  await act(async () => { pending.resolve(frame(2, 2)); });
  await advance(5000);
  expect(request).toHaveBeenCalledTimes(4);
});
