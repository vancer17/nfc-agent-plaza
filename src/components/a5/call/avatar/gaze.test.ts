/** 验证视线跨区域、重新进入和长帧间隔时的连续性。 */
import { test } from "vitest";
import assert from "node:assert/strict";
import { createGaze } from "./gaze";

/** 模拟不同帧率下连续绘制同一段时间。 */
function run(gaze: ReturnType<typeof createGaze>, start: number, duration: number, dt = 10): number[] {
  let state: readonly number[] = [];
  for (let offset = dt; offset <= duration; offset += dt) {
    state = gaze.step(start + offset, dt);
  }
  return [...state];
}

test("跨过头像边缘时视线方向和幅度连续", () => {
  const gaze = createGaze();
  gaze.follow(0.999, 0);
  const [inside] = run(gaze, 0, 600);
  gaze.follow(1.001, 0);
  const [outside] = run(gaze, 600, 600);
  assert.ok(inside > 0.8 && outside >= inside && outside - inside < 0.003);
  gaze.follow(-90, 120);
  const [x, y] = run(gaze, 1200, 1000);
  assert.ok(x < 0 && y > 0 && Math.hypot(x, y) <= 1.160001);
  assert.ok(Math.abs(x / y + 0.75) < 0.0001);
});

test("离开通话区先停留再平缓回正", () => {
  const gaze = createGaze();
  gaze.follow(2, 0);
  const [start] = run(gaze, 0, 600);
  gaze.release(600);
  const [held] = run(gaze, 600, 160);
  assert.ok(Math.abs(held - start) < 0.0001);
  let prev = held;
  for (let t = 770; t <= 1750; t += 10) {
    const [x] = gaze.step(t, 10);
    assert.ok(x >= 0 && x <= prev + 0.00001 && prev - x < 0.035);
    prev = x;
  }
  assert.ok(prev < 0.005);
});

test("快速回到通话区可直接转向另一侧", () => {
  const gaze = createGaze();
  gaze.follow(1, 0);
  run(gaze, 0, 500);
  gaze.release(500);
  run(gaze, 500, 110);
  gaze.follow(-1, 0);
  assert.ok(gaze.step(620, 10)[0] > 0.75);
  assert.ok(run(gaze, 620, 900)[0] < -0.8);
  gaze.reset();
  assert.deepEqual(gaze.step(3000, 1480), [0, 0, 0]);
});

test("姿态与帧率无关，丢帧不会让视线突变", () => {
  /** 返回指定帧间隔下的最后一帧。 */
  const state = (dt: number): number[] => {
    const gaze = createGaze();
    gaze.follow(2, 1);
    return run(gaze, 0, 100, dt);
  };
  assert.ok(Math.abs(state(10)[0] - state(50)[0]) < 1e-8);
  const gaze = createGaze();
  gaze.follow(2, 0);
  const [start] = run(gaze, 0, 500);
  gaze.release(500);
  assert.ok(gaze.step(5500, 5000)[0] > 0.9 * start);
});
