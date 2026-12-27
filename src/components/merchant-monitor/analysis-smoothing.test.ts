import { expect, it } from "vitest";
import type { AnalysisBox } from "@/domain/monitor-analytics";
import { BoxSmoother } from "./analysis-smoothing";

function person(trackId: number, x: number, state?: AnalysisBox["state"]): AnalysisBox {
  return { trackId, xyxy: [x, .1, x + .2, .7], score: .8, state };
}

function sample(seq: number, ...boxes: AnalysisBox[]) {
  return { streamEpoch: "a", seq, rtpTimestamp: seq * 18000, boxes };
}

it("按机位和轨迹独立平滑，弱实测参与更新，重复重绘不继续移动也不回写数据", () => {
  const a = new BoxSmoother(), b = new BoxSmoother();
  a.update(sample(1, person(17, .1), person(8, .5)), 5);
  const next = sample(2, person(8, .495), person(17, .105, "weak"));
  const displayed = a.update(next, 5);
  expect(displayed[0].xyxy[0]).toBeCloseTo(.49825, 5);
  expect(displayed[1].xyxy[0]).toBeCloseTo(.10175, 5);
  expect(displayed[1].state).toBe("weak");
  expect(a.update(next, 5)).toBe(displayed);
  expect(next.boxes[1].xyxy[0]).toBe(.105);
  expect(b.update(next, 5)).toEqual(next.boxes);
});

it("慢速边缘变动比行走时平滑得更强，大步移动无拖尾", () => {
  const view = new BoxSmoother();
  view.update(sample(1, person(1, .1), person(2, .1), person(3, .1)), 5);
  const current = sample(2, person(1, .105), person(2, .15), person(3, .2));
  current.boxes[0].xyxy[3] = .72;
  const [slow, moving, fast] = view.update(current, 5);
  expect(slow.xyxy[3]).toBeCloseTo(.707, 5);
  expect((moving.xyxy[0] - .1) / .05).toBeGreaterThan((slow.xyxy[0] - .1) / .005);
  expect(fast.xyxy).toEqual(current.boxes[2].xyxy);
});

it("遮挡时只冻结当批仍在场者，恢复实测立即重新定位，空场或断流后丢弃坐标", () => {
  const view = new BoxSmoother();
  view.update(sample(1, person(1, .1), person(2, .6)), 5);
  const displayed = view.update(sample(2, person(1, .105, "held")), 5);
  expect(displayed).toEqual([person(1, .1, "held")]);
  const fresh = sample(3, person(1, .11), person(2, .605));
  expect(view.update(fresh, 5)).toEqual(fresh.boxes);
  expect(view.update(sample(4), 5)).toEqual([]);
  const afterEmpty = sample(5, person(1, .115));
  expect(view.update(afterEmpty, 5)).toEqual(afterEmpty.boxes);
  view.clear();
  const afterStall = sample(6, person(1, .12));
  expect(view.update(afterStall, 5)).toEqual(afterStall.boxes);
});

it("换代、丢包、RTP 断档、降频或恢复时立即跟随实测，正常回绕不影响平滑", () => {
  const view = new BoxSmoother();
  view.update({ ...sample(0, person(1, .1)), rtpTimestamp: 2 ** 32 - 9000 }, 5);
  expect(view.update({ ...sample(1, person(1, .105)), rtpTimestamp: 9000 }, 5)[0].xyxy[0]).toBeLessThan(.105);
  const frames = [
    sample(3, person(1, .11)),
    { ...sample(4, person(1, .115)), rtpTimestamp: 90000 },
    { ...sample(5, person(1, .12)), rtpTimestamp: 108000, reduced: true },
    { ...sample(6, person(1, .125)), rtpTimestamp: 126000 },
    { ...sample(7, person(1, .13)), rtpTimestamp: 144000, streamEpoch: "b" },
  ];
  for (const frame of frames) expect(view.update(frame, 5)).toEqual(frame.boxes);
});
