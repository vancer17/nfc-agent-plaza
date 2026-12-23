/** 监控标定交互测试。用固定尺寸的本地空画面验证画幅换算、未完成操作与几何编辑，无视频请求。 */
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { MonitorRule } from "@/domain/monitor-rules";
import { RuleEditor } from "./rule-editor";

/** 模拟弹窗受控草稿。原始画幅与显示尺寸不同，且画布不在页面原点。 */
function setup() {
  const change = vi.fn<(rule: MonitorRule) => void>();
  const pending = vi.fn<(value: boolean) => void>();
  /** 只记录编辑器提交的有效结果，并以父组件状态回填。 */
  function Frame() {
    const [rule, setRule] = useState<MonitorRule>({ width: 1600, height: 900, line: null, zones: [] });
    /** 记录规则提交窗口，与真实父层一样重新渲染。 */
    function update(next: MonitorRule): void {
      change(next);
      setRule(next);
    }
    return <RuleEditor image="data:image/jpeg;base64," rule={rule} onChange={update} onPendingChange={pending} />;
  }
  render(<Frame />);
  const canvas = screen.getByLabelText("标定画面");
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(30, 20, 800, 450));
  /** 输入相对画面左上角的显示像素，模拟一次落点。 */
  function point(x: number, y: number): void {
    fireEvent.click(canvas, { clientX: 30 + x, clientY: 20 + y });
  }
  /** 触摸拖到指定位置，松手前后分别检查预览与提交。 */
  function drag(index: number, x: number, y: number): void {
    const handle = screen.getByLabelText(`拖动顶点 ${index}`);
    Object.assign(handle, { setPointerCapture: vi.fn() });
    const pointer = { pointerId: 3, pointerType: "touch", button: 0 };
    const coords = { clientX: 30 + x, clientY: 20 + y };
    fireEvent.pointerDown(handle, pointer);
    const count = change.mock.calls.length;
    fireEvent.pointerMove(canvas, { ...pointer, ...coords });
    expect(change).toHaveBeenCalledTimes(count);
    fireEvent.pointerUp(canvas, { ...pointer, ...coords });
  }
  /** 最近一次提交的有效草稿。 */
  function result(): MonitorRule {
    return change.mock.calls[change.mock.calls.length - 1][0];
  }
  return { point, drag, change, pending, result };
}

/** 按可访问名称触发桌面及触屏共用的操作。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** 输入区域名称，模拟实际的确认及重名流程。 */
function nameZone(value: string): void {
  fireEvent.change(screen.getByLabelText("区域名称"), { target: { value } });
}

describe("门店监控标定", /** 逐项验证受控规则与本地选点的边界。 */ () => {
  it("门线按原始像素的法线指示进店方向，取消重画、反转和撤销不丢端点", /** 在非正方形画幅画斜线。 */ () => {
    const { point, change, pending, result } = setup();
    click("绘制门线");
    point(200, 45);
    point(200, 45);
    expect(screen.getByRole("alert")).toHaveTextContent("重合");
    expect(change).not.toHaveBeenCalled();
    expect(pending.mock.calls).toEqual([[true]]);
    point(380, 225);
    const original = { a: { x: .25, y: .1 }, b: { x: .475, y: .5 }, reverse: false };
    expect(result().line).toEqual(original);
    expect(pending.mock.calls).toEqual([[true], [false]]);
    expect(screen.getByLabelText("进店方向").getAttribute("transform")).toContain("rotate(45)");
    click("重画门线");
    point(50, 90);
    click("取消绘制");
    expect(change).toHaveBeenCalledTimes(1);
    click("反转方向");
    expect(result().line).toEqual({ ...original, reverse: true });
    expect(screen.getByLabelText("进店方向").getAttribute("transform")).toContain("rotate(225)");
    click("撤销");
    expect(result().line).toEqual(original);
    click("删除门线");
    expect(result().line).toBeNull();
  });

  it("退化或自交区域不能提交，允许撤回末点后点击起点闭合", /** 在同次草稿内修正非法多边形。 */ () => {
    const { point, change, pending, result } = setup();
    click("绘制区域");
    nameZone("入口");
    point(40, 45);
    point(400, 225);
    point(760, 405);
    click("完成区域");
    expect(screen.getByRole("alert")).toHaveTextContent("面积为零");
    click("撤销");
    point(40, 225);
    point(400, 45);
    click("完成区域");
    expect(screen.getByRole("alert")).toHaveTextContent("自交");
    expect(change).not.toHaveBeenCalled();
    click("撤销");
    point(42, 45);
    expect(pending.mock.calls).toEqual([[true], [false]]);
    expect(result().zones[0]).toMatchObject({
      name: "入口",
      points: [{ x: .05, y: .1 }, { x: .5, y: .5 }, { x: .05, y: .5 }],
    });
  });

  it("区域允许重叠，拒绝同名，改名保留标识，删除后可撤销", /** 比较改名前后的稳定区域标识。 */ () => {
    const { point, change, result } = setup();
    for (const x of [40, 80]) {
      click("绘制区域");
      nameZone("收银区");
      point(x, 45);
      point(400, 45);
      point(x, 300);
      click("完成区域");
    }
    expect(screen.getByRole("alert")).toHaveTextContent("不能重复");
    expect(change).toHaveBeenCalledTimes(1);
    nameZone("货架");
    click("完成区域");
    expect(screen.getByText(/各区域分别统计/)).toBeInTheDocument();
    const previous = result().zones[1];
    click("重命名货架");
    nameZone("冷柜");
    click("确认名称");
    expect(result().zones[1]).toEqual({ ...previous, name: "冷柜" });
    click("删除收银区");
    expect(result().zones).toHaveLength(1);
    click("撤销");
    expect(result().zones).toHaveLength(2);
  });

  it("越界拖动限制到画面内，非法拖动回退，不向父层传递中间状态", /** 验证触屏拖动和撤销历史。 */ () => {
    const { point, drag, change, pending, result } = setup();
    click("绘制区域");
    point(40, 45);
    point(400, 45);
    point(40, 300);
    click("完成区域");
    drag(1, 400, 45);
    expect(change).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toHaveTextContent("面积为零");
    drag(1, -50, -40);
    expect(change).toHaveBeenCalledTimes(2);
    expect(result().zones[0].points[0]).toEqual({ x: 0, y: 0 });
    expect(pending.mock.calls).toEqual([[true], [false]]);
    click("撤销");
    expect(result().zones[0].points[0]).toEqual({ x: .05, y: .1 });
  });
});
