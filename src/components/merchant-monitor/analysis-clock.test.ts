/** 客流叠层在真实相机常见的回绕、乱序、低帧率及画幅变化下的约束。 */
import { expect, it } from "vitest";
import type { AnalysisItem } from "@/domain/monitor-analytics";
import { analysisDoorSchema } from "@/domain/monitor-analytics";
import { PresentationClock } from "./analysis-clock";
import { doorFromLine, fitPicture, pickPoint } from "./analysis-geometry";

/** 构造可控时钟的有效观测，默认第一代进程、一个人。 */
function sample(seq: number, rtpTimestamp: number, ageMs = 0): AnalysisItem {
  return {
    cameraId: "c1", sourceId: "s1", revision: 1, quality: "main", streamEpoch: "a", seq, rtpTimestamp, ageMs,
    status: "ok", boxes: [{ trackId: 1, xyxy: [0, 0, .5, .5], score: .9 }],
  };
}

it("越过 RTP 回绕点后仍等未来空场对齐，拒绝乱序旧框和更大序列号的旧时间", /** 待呈现观测不能提前占位。 */ () => {
  const clock = new PresentationClock();
  const first = sample(1, 2 ** 32 - 9000);
  const next = { ...sample(2, 9000), boxes: [] };
  expect(clock.accept(first, 0, 350)).toBe(true);
  expect(clock.accept(next, 50, 350)).toBe(true);
  expect(clock.match(0, 100, 350)?.item).toBe(first);
  expect(clock.match(9000, 200, 350)?.item.boxes).toEqual([]);
  expect(clock.accept(first, 201, 350)).toBe(false);
  expect(clock.accept(sample(3, 0), 205, 350)).toBe(false);
  expect(clock.match(0, 210, 350)).toBeUndefined();
});

it("RTP 时差和到达前后的帧龄各有限制，重复到达不能续命", /** 任意时钟超出限值则清框。 */ () => {
  const clock = new PresentationClock();
  clock.accept(sample(1, 0), 0, 350);
  expect(clock.match(31500, 10, 350)).toBeUndefined();
  clock.accept(sample(2, 33000, 340), 20, 350);
  expect(clock.match(33000, 29, 350)?.item.seq).toBe(2);
  expect(clock.accept(sample(2, 33000), 29, 350)).toBe(false);
  expect(clock.match(33000, 30, 350)).toBeUndefined();
});

it("重启后从新时钟开始，撤下已停机和旧代迟到帧", /** 检测断开不允许复活任何历史轨迹。 */ () => {
  const clock = new PresentationClock();
  clock.accept(sample(500, 32000), 0, 500);
  expect(clock.accept({ ...sample(1, 0), streamEpoch: "b" }, 1, 500)).toBe(true);
  expect(clock.accept(sample(501, 32100), 2, 500)).toBe(false);
  expect(clock.match(100, 3, 500)?.item.seq).toBe(1);
  clock.accept({ ...sample(1, 0), status: "offline", streamEpoch: "b" }, 4, 500);
  expect(clock.match(100, 5, 500)).toBeUndefined();
});

it("有效画幅排除黑边，缩放后坐标仍然对应，两侧确认带不能越界", /** 回投使用实际内容矩形。 */ () => {
  const rect = fitPicture(800, 600, 1920, 1080)!;
  expect(rect).toEqual({ left: 0, top: 75, width: 800, height: 450 });
  expect(pickPoint(rect, 400, 50)).toBeNull();
  expect(pickPoint(rect, 400, 300)).toEqual([.5, .5]);
  expect(fitPicture(800, 600, 0, 0)).toBeNull();
  expect(doorFromLine([[.2, 0], [.9, 0]], 16 / 9)).toBeNull();
  expect(doorFromLine([[.2, .1], [.2, .1]], 16 / 9)).toBeNull();
  expect(analysisDoorSchema.safeParse(doorFromLine([[.01, .8], [.88, .2]], 16 / 9)).success).toBe(true);
});
