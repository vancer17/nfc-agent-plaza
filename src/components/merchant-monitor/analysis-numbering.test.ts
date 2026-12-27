import { expect, it } from "vitest";
import type { AnalysisBox } from "@/domain/monitor-analytics";
import { DisplayNumbers } from "./analysis-numbering";

function box(trackId: number, x: number, score = .9): AnalysisBox {
  return { trackId, xyxy: [x, .2, x + .1, .8], score };
}

it("按水平中心首次编号，交叉后保持原号且不修改输入顺序", () => {
  const display = new DisplayNumbers();
  const first = [box(158, .7), box(146, .4), box(147, .1)];
  const expected = new Map([[147, 1], [146, 2], [158, 3]]);
  expect(display.assign(first)).toEqual(expected);
  expect(first.map(b => b.trackId)).toEqual([158, 146, 147]);
  expect(display.assign([box(146, .4), box(147, .7, .8), box(158, .1, .7)])).toEqual(expected);
});

it("保留范围内的序号，再从左到右填补多个空缺", () => {
  const display = new DisplayNumbers();
  const previous = display.assign([box(40, 0), box(50, .1), box(60, .2), box(70, .3), box(80, .4), box(90, .5)]);
  const next = [box(70, .3), box(120, .8), box(50, .1), box(110, .7), box(80, .4)];
  expect(display.assign(next)).toEqual(new Map([[110, 1], [50, 2], [120, 3], [70, 4], [80, 5]]));
  expect(previous.get(80)).toBe(5);
  expect(display.assign([box(70, .4)])).toEqual(new Map([[70, 1]]));
});

it("遮挡与弱实测保号，同帧有人进出不挪动留场者，人数减少才回收超出范围的末号", () => {
  const display = new DisplayNumbers();
  const a = box(10, .1), b = box(20, .3), c = box(30, .5), d = box(40, .6);
  const initial = display.assign([a, b, c]);
  expect(display.assign([c, { ...a, state: "held" }, { ...b, state: "weak" }])).toEqual(initial);
  expect(display.assign([c, b, d])).toEqual(new Map([[40, 1], [20, 2], [30, 3]]));
  expect(display.assign([c, b])).toEqual(new Map([[30, 1], [20, 2]]));
});

it("每路独立编号，空场及显式换代均丢弃旧的对应关系", () => {
  const a = new DisplayNumbers(), b = new DisplayNumbers();
  const before = [box(9, .1), box(3, .5)], after = [box(9, .5), box(3, .1)];
  expect(a.assign(before).get(9)).toBe(1);
  expect(b.assign(after).get(9)).toBe(2);
  expect(a.assign(after).get(9)).toBe(1);
  expect(a.assign([]).size).toBe(0);
  expect(a.assign(after).get(9)).toBe(2);
  b.clear();
  expect(b.assign(before).get(9)).toBe(1);
});
