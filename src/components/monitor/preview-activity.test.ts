/**
 * 模拟浏览器标签、冻结和后台计时器节流。只测试商家预览的状态切换，不加载摄像头。
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PreviewActivity } from "./preview-activity";

let activity: PreviewActivity;
let detach: () => void;
const verify = vi.fn();
const stop = vi.fn();

/** 同一状态允许重复事件，以覆盖多来源通知。 */
function hide(hidden: boolean): void {
  vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(/** 每次从已经授权的前台页面开始。 */ (): void => {
  vi.useFakeTimers();
  hide(false);
  activity = new PreviewActivity();
  detach = activity.attach(verify.mockClear(), stop.mockClear());
});

afterEach(/** 不影响同文件其余页面事件测试。 */ (): void => {
  detach();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("手机重复隐藏不延长五秒宽限，失焦不触发隐藏", /** 仅按首次隐藏记录截止时间。 */ (): void => {
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
  window.dispatchEvent(new Event("blur"));
  expect(activity.canPlay()).toBe(true);
  hide(true);
  vi.advanceTimersByTime(4900);
  expect(activity.canPlay()).toBe(false);
  expect(activity.canRenew()).toBe(true);
  hide(true);
  vi.advanceTimersByTime(100);
  expect(activity.canRenew()).toBe(false);
  hide(false);
  hide(false);
  expect(verify).toHaveBeenCalledOnce();
  expect(activity.canPlay()).toBe(false);
  activity.verified();
  expect(activity.canPlay()).toBe(true);
});

it("后台计时器被推迟时用实际时间重新判定", /** 桌面实际离开时间已超过十五秒。 */ (): void => {
  hide(true);
  vi.setSystemTime(Date.now() + 16000);
  hide(false);
  expect(verify).toHaveBeenCalledOnce();
  expect(activity.canPlay()).toBe(false);
});

it("短时隐藏但目录租约接近过期时先重新核验", /** 上次目录检查接近十秒前，随后浏览器暂停续租。 */ (): void => {
  vi.advanceTimersByTime(9500);
  hide(true);
  vi.advanceTimersByTime(11000);
  hide(false);
  expect(verify).toHaveBeenCalledOnce();
  expect(activity.canPlay()).toBe(false);
});

it("离页和冻结立即释放，缓存恢复和可见事件只复核一次", /** 返回后台标签时不恢复预览。 */ (): void => {
  hide(true);
  window.dispatchEvent(new Event("pagehide"));
  expect(activity.canRenew()).toBe(false);
  document.dispatchEvent(new Event("freeze"));
  document.dispatchEvent(new Event("resume"));
  hide(false);
  expect(verify).not.toHaveBeenCalled();
  window.dispatchEvent(new Event("pageshow"));
  window.dispatchEvent(new Event("pageshow"));
  expect(verify).toHaveBeenCalledOnce();
  hide(true);
  activity.verified();
  expect(activity.canPlay()).toBe(false);
  hide(false);
  expect(verify).toHaveBeenCalledTimes(2);
  activity.verified();
  expect(activity.canPlay()).toBe(true);
  document.dispatchEvent(new Event("freeze"));
  expect(activity.canRenew()).toBe(false);
  detach();
  document.dispatchEvent(new Event("resume"));
  expect(verify).toHaveBeenCalledTimes(2);
});
