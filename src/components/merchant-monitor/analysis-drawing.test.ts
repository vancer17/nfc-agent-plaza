import { expect, it, vi } from "vitest";
import type { AnalysisBox, AnalysisRule } from "@/domain/monitor-analytics";
import { paintBoxes, paintRules } from "./analysis-drawing";

/** 只记录画布操作，无需原始视频或浏览器绘图后端。 */
function surface(width = 800) {
  const canvas = document.createElement("canvas");
  Object.defineProperties(canvas, { clientWidth: { value: width }, clientHeight: { value: 450 } });
  const ctx = {
    canvas, clearRect: vi.fn(), beginPath: vi.fn(), lineTo: vi.fn(), closePath: vi.fn(), arc: vi.fn(),
    globalAlpha: 1, save: vi.fn(), restore: vi.fn(), setLineDash: vi.fn(),
    stroke: vi.fn(), strokeRect: vi.fn(), fill: vi.fn(), fillRect: vi.fn(), fillText: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
  };
  Object.defineProperty(canvas, "getContext", { value: () => ctx });
  return ctx;
}

const boxes: AnalysisBox[] = [
  { trackId: 146, xyxy: [.5, 0, .75, .5], score: .9 },
  { trackId: 158, xyxy: [.1, .2, .3, .8], score: .7 },
];
const numbers = new Map([[158, 1], [146, 2]]);

it("完整画面只标计数序号，贴边序号不溢出，清框时不再写字", () => {
  const ctx = surface();
  paintBoxes(ctx.canvas, boxes, numbers);
  expect(ctx.strokeRect).toHaveBeenCalledTimes(2);
  expect(ctx.strokeRect).toHaveBeenCalledWith(400, 0, 200, 225);
  expect(ctx.fillText.mock.calls.map(([text]) => text)).toEqual(["2", "1"]);
  expect(ctx.fillRect.mock.calls[0][1]).toBe(0);
  paintBoxes(ctx.canvas, []);
  expect(ctx.clearRect).toHaveBeenCalledTimes(2);
  expect(ctx.fillText).toHaveBeenCalledTimes(2);
});

it("只对遮挡框和序号降透明度并用虚线，后续弱实测仍为实线", () => {
  const ctx = surface();
  const opacity = vi.fn();
  Object.defineProperty(ctx, "globalAlpha", { set: opacity });
  paintBoxes(ctx.canvas, [{ ...boxes[0], state: "held" }, { ...boxes[1], state: "weak" }], numbers);
  expect(ctx.save).toHaveBeenCalledOnce();
  expect(opacity).toHaveBeenCalledExactlyOnceWith(.65);
  expect(ctx.setLineDash).toHaveBeenCalledExactlyOnceWith([5, 4]);
  expect(ctx.fillText.mock.calls.map(([text]) => text)).toEqual(["2", "1"]);
  expect(ctx.restore).toHaveBeenCalledOnce();
  const restore = ctx.restore.mock.invocationCallOrder[0];
  expect(restore).toBeGreaterThan(ctx.fillText.mock.invocationCallOrder[0]);
  expect(restore).toBeLessThan(ctx.strokeRect.mock.invocationCallOrder[1]);
});

it("缩略画面或缺少显示序号时仍画框，绝不回退到跟踪编号", () => {
  const small = surface(379), full = surface();
  paintBoxes(small.canvas, boxes, numbers);
  paintBoxes(full.canvas, boxes);
  for (const ctx of [small, full]) {
    expect(ctx.strokeRect).toHaveBeenCalledTimes(2);
    expect(ctx.fillText).not.toHaveBeenCalled();
    expect(ctx.fillRect).not.toHaveBeenCalled();
  }
});

const rule: AnalysisRule = {
  cameraId: "c1", sourceId: "s1", revision: 1, fps: 5, enabled: true, quality: "main",
  zones: [{ key: "desk", label: "左侧工位", polygon: [[.1, .1], [.3, .1], [.3, .3]] }],
  door: {
    line: [[.1, .5], [.8, .5]],
    inside: [[.1, .3], [.8, .3], [.8, .5]],
    outside: [[.1, .7], [.8, .7], [.8, .5]],
  },
};

it("预览保留区域和确认区的闭合填充、门线描边，移除文字和背景", () => {
  const ctx = surface();
  paintRules(ctx.canvas, rule, "preview");
  expect(ctx.closePath).toHaveBeenCalledTimes(3);
  expect(ctx.fill).toHaveBeenCalledTimes(3);
  expect(ctx.stroke).toHaveBeenCalledTimes(4);
  expect(ctx.fillText).not.toHaveBeenCalled();
  expect(ctx.fillRect).not.toHaveBeenCalled();
});

it("标定仍展示区域名称、门线方向和未完成草稿端点", () => {
  const ctx = surface();
  paintRules(ctx.canvas, rule, "editor", [[.2, .2], [.3, .2]]);
  expect(ctx.fillText.mock.calls.map(([text]) => text)).toEqual(["左侧工位", "门内", "门外"]);
  expect(ctx.closePath).toHaveBeenCalledTimes(3);
  expect(ctx.stroke).toHaveBeenCalledTimes(5);
  expect(ctx.arc).toHaveBeenCalledTimes(2);
});
