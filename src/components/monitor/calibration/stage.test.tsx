/** 标定画布测试。合成画幅验证触摸、指针、键盘与编辑历史契约，不请求实际机位。 */
import { useState, type ComponentProps, type JSX } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CalibrationFrame, Point } from "@/domain/calibration";
import { adjust, entranceArrow, hitTest } from "./hit-testing";
import { fit, project } from "./projection";
import { Stage } from "./stage";

const frame: CalibrationFrame = {
  base: "base", version: "v1", revision: 1, width: 848, height: 480, frameRef: "freeze", jpeg: "AA==",
  geometry: { zones: [], exclude: [], position_regions: [], heat_exclude: [] }, rollback: null,
};
const square: Point[] = [[.2, .2], [.8, .2], [.8, .8], [.2, .8]];
const zone = { kind: "zones", index: 0 } as const;

beforeEach(/** 只替换 JSDOM 不具备的 SVG 布局与捕获能力。 */ (): void => {
  vi.stubGlobal("ResizeObserver", class {
    /** 测试视口固定。 */
    observe(): void {}
    /** 不注册真实监听。 */
    disconnect(): void {}
  });
  vi.spyOn(SVGElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 848, 480));
  SVGElement.prototype.setPointerCapture = vi.fn();
});
afterEach(/** 释放本用例添加的浏览器模拟能力。 */ (): void => {
  Reflect.deleteProperty(SVGElement.prototype, "setPointerCapture");
  vi.unstubAllGlobals();
});

/** 记录每次草稿提交并模拟上层回显，避免把拖动预览误计为历史变更。 */
function mount(initial: Point[], props: Partial<ComponentProps<typeof Stage>> = {}): {
  save: ReturnType<typeof vi.fn<(points: Point[]) => void>>; board: HTMLElement;
} {
  const save = vi.fn<(points: Point[]) => void>();
  /** 每次编辑都替换原点列，保持其他字段不变。 */
  function Editor(): JSX.Element {
    const [points, update] = useState(initial);
    const geometry = props.active?.kind === "line"
      ? { ...frame.geometry, door: { key: "door", line: points, inside: [], outside: [] } }
      : { ...frame.geometry, zones: [{ key: "zone", polygon: points }] };
    return <Stage frame={frame} active={zone} geometry={geometry} change={
      /** 上层不修改组件传入的点列。 */ (next): void => { save(next); update(next); }
    } {...props} />;
  }
  render(<Editor />);
  return { save, board: screen.getByRole("application", { name: "标定画布" }) };
}

/** 把归一化位置换算为触屏操作。 */
function point([x, y]: Point): PointerEventInit {
  return { pointerId: 7, pointerType: "touch", clientX: 848 * x, clientY: 480 * y };
}

/** 单次触摸或拖动；长距离手势含一次中间预览。 */
function draw(board: HTMLElement, start: Point, end?: Point): void {
  fireEvent.pointerDown(board, point(start));
  if (end) fireEvent.pointerMove(board, point([(start[0] + end[0]) / 2, (start[1] + end[1]) / 2]));
  fireEvent.pointerUp(board, point(end ?? start));
}

it("触摸闭合边按投影位置插点，支持按钮及键盘删除，空处点击后保护尾点和最少三点",
  /** 首尾边必须插在末点之后，且垂足不能保留触摸偏差。 */ (): void => {
    const { board, save } = mount(square);
    const remove = screen.getByRole("button", { name: "删除顶点" }) as HTMLButtonElement;
    draw(board, [.21, .48]);
    expect(save).toHaveBeenLastCalledWith([...square, [.2, expect.closeTo(.48, 8)]]);
    expect(remove.disabled).toBe(false);
    fireEvent.click(remove);
    expect(save).toHaveBeenLastCalledWith(square);
    draw(board, square[2]);
    draw(board, [.5, .5]);
    fireEvent.keyDown(board, { key: "Backspace" });
    expect(save).toHaveBeenCalledTimes(2);
    draw(board, square[1]);
    fireEvent.keyDown(board, { key: "Delete" });
    expect(save).toHaveBeenLastCalledWith([square[0], square[2], square[3]]);
    draw(board, square[2]);
    expect(remove.disabled).toBe(true);
    fireEvent.keyDown(board, { key: "Backspace" });
    expect(save).toHaveBeenCalledTimes(3);
  });

it("沿边直接拖出新点只提交一次，取消手势不记入历史，键盘微调选中点",
  /** 按下、移动和取消分别校验局部预览与实际提交的边界。 */ (): void => {
    const { board, save } = mount(square);
    fireEvent.pointerDown(board, point([.5, .2]));
    fireEvent.pointerMove(board, point([.5, .1]));
    expect(board.querySelectorAll("circle")).toHaveLength(5);
    fireEvent.pointerCancel(board, point([.5, .1]));
    expect(board.querySelectorAll("circle")).toHaveLength(4);
    fireEvent.pointerDown(board, point([.5, .2]));
    fireEvent.pointerMove(board, point([.5, .1]));
    fireEvent.keyDown(board, { key: "Escape" });
    fireEvent.pointerUp(board, point([.5, .1]));
    expect(board.querySelectorAll("circle")).toHaveLength(4);
    draw(board, [.5, .2], [.5, .1]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenLastCalledWith([square[0], [.5, .1], ...square.slice(1)]);
    fireEvent.keyDown(board, { key: "ArrowRight", shiftKey: true });
    expect(save).toHaveBeenLastCalledWith([square[0], [.5 + 10 / 544, .1], ...square.slice(1)]);
    fireEvent.keyDown(board, { key: "Escape" });
    fireEvent.keyDown(board, { key: "Backspace" });
    expect(save).toHaveBeenCalledTimes(2);
  });

it("绘制未结束时允许在临时闭合边附近继续点选，点击首点或回车结束",
  /** 草图不启用沿边吸附。 */ (): void => {
    const finish = vi.fn();
    const { board, save } = mount(square.slice(0, 3), { sketching: true, finish });
    draw(board, [.49, .51]);
    expect(save).toHaveBeenLastCalledWith([...square.slice(0, 3), [expect.closeTo(.49, 8), .51]]);
    draw(board, square[0]);
    fireEvent.keyDown(board, { key: "Enter" });
    expect(finish).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledTimes(1);
  });

it("门线一次拖出，移动整条线保留长度，点空白不产生第三点",
  /** 手势只提交两次，第三次点选不推断店内。 */ (): void => {
    const { board, save } = mount([], { active: { kind: "line" } });
    draw(board, [.25, .25], [.75, .25]);
    expect(save).toHaveBeenLastCalledWith([[.25, .25], [.75, .25]]);
    draw(board, [.5, .25], [.875, .5]);
    expect(save).toHaveBeenLastCalledWith([[.5, .5], [1, .5]]);
    draw(board, [.5, .9]);
    expect(save).toHaveBeenCalledTimes(2);
  });

it("对角拖出矩形只写入一条记录，整体平移贴边后四角仍保持相对位置",
  /** 不将单击或退化成直线的手势当作矩形。 */ (): void => {
    const finish = vi.fn();
    const { board, save } = mount([], { tool: "rect", finish });
    draw(board, [.2, .2]);
    draw(board, [.2, .2], [.2, .5]);
    draw(board, [.2, .2], [.8, .8]);
    expect(save).toHaveBeenCalledTimes(1);
    for (const [i, [x, y]] of square.entries()) {
      expect(save.mock.calls[0][0][i][0]).toBeCloseTo(x, 12);
      expect(save.mock.calls[0][0][i][1]).toBeCloseTo(y, 12);
    }
    expect(finish).toHaveBeenCalledOnce();
    draw(board, [.5, .5], [.9, .5]);
    expect(save).toHaveBeenLastCalledWith([[expect.closeTo(.4), .2], [1, .2], [1, .8], [expect.closeTo(.4), .8]]);
  });

it("预检选中问题顶点，高亮错误边；键盘可在指定边中点插点",
  /** 错误定位和沿边插点均按原图顶点序号操作。 */ async (): Promise<void> => {
    const issue = { layer: zone, message: "边交叉", vertices: [1], edges: [0] };
    const { board, save } = mount(square, { issues: [issue], focusIssue: issue });
    await waitFor(/** 视口调整完成后顶点同时具备问题和选中标记。 */ (): void => {
      expect(board.querySelector('[data-invalid="true"][data-selected="true"]')?.getAttribute("aria-label")).toBe("统计区顶点 2");
    });
    expect(board.querySelector("[data-invalid-edge]")?.getAttribute("data-invalid-edge")).toBe("0");
    fireEvent.keyDown(screen.getByRole("button", { name: "统计区第 2 条边加点" }), { key: "Enter" });
    expect(save).toHaveBeenLastCalledWith([...square.slice(0, 2), [.8, .5], ...square.slice(2)]);
  });

it("手动确认区跨线时即时隐藏方向箭头，取消后恢复，切图层后旧手势不得提交",
  /** 在门线两侧使用矩形样例，沿真实屏幕坐标移动内侧顶点。 */ (): void => {
    const save = vi.fn();
    const door = {
      key: "gate", line: [[.25, .5], [.75, .5]] as Point[],
      outside: [[.25, .2], [.75, .2], [.75, .4], [.25, .4]] as Point[],
      inside: [[.25, .6], [.75, .6], [.75, .8], [.25, .8]] as Point[],
    };
    const props = { frame, active: { kind: "inside" } as const, geometry: { ...frame.geometry, door }, change: save };
    const { rerender } = render(<Stage {...props} />);
    const board = screen.getByRole("application", { name: "标定画布" });
    expect(screen.queryByLabelText("进店方向")).not.toBeNull();
    expect(screen.queryByTestId("door-extension")).not.toBeNull();
    fireEvent.pointerDown(board, point(door.inside[0]));
    fireEvent.pointerMove(board, point([.25, .3]));
    expect(screen.queryByLabelText("进店方向")).toBeNull();
    rerender(<Stage {...props} selectionEpoch={1} />);
    fireEvent.pointerUp(board, point([.25, .3]));
    expect(screen.queryByLabelText("进店方向")).not.toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

it("各方向旋转与缩放保持最近边命中和门线真实法向，64 点图形禁止插入",
  /** 用屏幕向量验证中点、方向和垂直关系，不依赖 SVG 字符串格式。 */ (): void => {
    for (const turns of [0, 1, 2, 3]) {
      const matrix = fit([1280, 800], [848, 480], { zoom: 2, turns, pan: [20, 10] });
      const hit = hitTest(matrix, square, project(matrix, [.2, .5]), "polygon", false)!;
      expect(hit).toMatchObject({ kind: "edge", index: 3 });
      const points = Array<Point>(64).fill([.5, .5]);
      expect(adjust(points, hit, false, [0, 0])).toBe(points);
      const [a, b] = [project(matrix, square[0]), project(matrix, square[2])];
      const [p, q] = entranceArrow([square[0], square[2]], 1, matrix);
      expect(p[0] + q[0]).toBeCloseTo(a[0] + b[0]);
      expect(p[1] + q[1]).toBeCloseTo(a[1] + b[1]);
      expect((b[0] - a[0]) * (q[0] - p[0]) + (b[1] - a[1]) * (q[1] - p[1])).toBeCloseTo(0);
      expect((b[0] - a[0]) * (q[1] - p[1]) - (b[1] - a[1]) * (q[0] - p[0])).toBeGreaterThan(0);
    }
  });
