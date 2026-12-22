/** 模拟受控视频时钟、乱序观测和撤权，不创建真实播放连接。 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { z } from "zod";
import { analysisBoxes, trackingResponse, type MonitorChannel } from "@/domain/monitor";
import type { LiveControl } from "./live-control";
import { LiveTracking, matchesPresentation, TrackingBoxes } from "./tracking";

const camera: MonitorChannel = {
  id: "a", group: "", label: "入口", version: "p1.2.1234567890123456", online: true, heatmap: false,
};

/** 仅测试浏览器准入后的边缘消息。 */
type Packet = z.infer<typeof trackingResponse>;
const first: Packet = { mode: "rtc", stamp: 5000, ageMs: 40, windowMs: 250, boxes: [[.2, .3, .8, .9, 17]] };

/** 同一个真实观测的第二版证据，业务统计独立由引擎提供。 */
function measured(evidence: "strong" | "weak", segment = "run:1", stamp = 5000): Packet {
  return { ...first, stamp, analysisVersion: 2, tracking: {
    segment, source: { num: String(stamp), den: 90000 }, observations: [{ id: 17, evidence }],
  } };
}

beforeEach(/** 确保虚拟浏览器前台可见。 */ (): void => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
});
afterEach(/** 释放虚拟时间及浏览器替身。 */ (): void => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("按采样周期选时间窗，覆盖 5 FPS 的原有空档且绝不提前展示，RTP 回绕不影响匹配",
  /** 不以到达顺序替代源时钟。 */ (): void => {
    expect(matchesPresentation("rtc", 20, 0xfffffff0, 250)).toBe(true);
    expect(matchesPresentation("rtc", 0xfffffff0, 20, 250)).toBe(false);
    expect(matchesPresentation("rtc", NaN, 20, 250)).toBe(false);
    expect(matchesPresentation("mse", 90000, 90001, 250)).toBe(false);
    expect(matchesPresentation("mse", 90000, 76500, 250)).toBe(true);
    expect(matchesPresentation("mse", 90000, 72000, 250)).toBe(true);
    expect(matchesPresentation("mse", 90000, 67500, 250)).toBe(false);
    expect(matchesPresentation("mse", 90000, 76500, 150)).toBe(false);
    expect(matchesPresentation("mse", 90000, 90000, 150)).toBe(true);
  });

it("画面只接受合法归一化框与短期编号，拒绝重复编号、置信度和缺失字段",
  /** 未同步和拒绝整帧的无效数据不能被解读为正常空场。 */ (): void => {
    expect(analysisBoxes.safeParse(first.boxes).success).toBe(true);
    expect(analysisBoxes.safeParse([[.1, .9, .5, .3, 17]]).success).toBe(false);
    expect(analysisBoxes.safeParse([[.2, .1, .5, .8]]).success).toBe(false);
    expect(analysisBoxes.safeParse([[.2, .1, .5, .8, 0]]).success).toBe(true);
    for (const id of [.98, -1, 1000000]) expect(analysisBoxes.safeParse([[.2, .1, .5, .8, id]]).success).toBe(false);
    expect(analysisBoxes.safeParse([[.2, .1, .5, .8, 17, .91]]).success).toBe(false);
    expect(analysisBoxes.safeParse([...first.boxes, ...first.boxes]).success).toBe(false);
  });

it("交叠框沿边缘内收，输出次序改变时不会重排同一组标签",
  /** 两个框都在右上角，标签需要错开。 */ (): void => {
    const a: Packet["boxes"][number] = [.97, 0, 1, .2, 17];
    const b: Packet["boxes"][number] = [.98, 0, 1, .3, 2];
    const view = render(<TrackingBoxes boxes={[a, b]} />);
    const firstLabel = screen.getByText("#002"), second = screen.getByText("#017");
    expect(firstLabel.style.top).not.toBe(second.style.top);
    expect(Number.parseFloat(firstLabel.style.left)).toBeLessThan(97);
    const top = second.style.top;
    view.rerender(<TrackingBoxes boxes={[b, a]} />);
    expect(screen.getByText("#017")).toBe(second);
    expect(second.style.top).toBe(top);
  });

it("第二版不得静默丢弃版本、代次或强弱证据，且观测必须与框一一对应", (): void => {
  const valid = measured("weak");
  expect(trackingResponse.parse(valid)).toEqual(valid);
  for (const invalid of [
    { ...valid, analysisVersion: 3 }, { ...valid, analysisVersion: undefined }, { ...valid, tracking: undefined },
    { ...valid, tracking: { ...valid.tracking, observations: [] } },
    { ...valid, tracking: { ...valid.tracking, observations: [{ id: 18, evidence: "weak" }] } },
    { ...valid, tracking: { ...valid.tracking, observations: [{ id: 17, evidence: "predicted" }] } },
    { ...valid, tracking: { ...valid.tracking, source: { num: "not-a-time", den: 90000 } } },
  ]) expect(trackingResponse.safeParse(invalid).success).toBe(false);
  expect(trackingResponse.safeParse(first).success).toBe(false);
});

it("强弱观测保留同代编号，弱框虚线但不推导人数，切代后相同数字是新身份", (): void => {
  const view = render(<TrackingBoxes {...measured("strong")} />);
  const original = screen.getByText("#017");
  const rect = screen.getByTestId("tracking-boxes").querySelector("rect");
  expect(rect).not.toHaveAttribute("stroke-dasharray");
  view.rerender(<TrackingBoxes {...measured("weak")} />);
  expect(screen.getByText("#017")).toBe(original);
  expect(rect).toHaveAttribute("stroke-dasharray", "5 4");
  expect(rect).toHaveAttribute("data-evidence", "weak");
  view.rerender(<TrackingBoxes {...measured("weak", "run:2")} />);
  expect(screen.getByText("#017")).not.toBe(original);
  view.rerender(<TrackingBoxes boxes={[]} tracking={{ ...measured("weak").tracking!, observations: [] }} />);
  expect(screen.queryByTestId("tracking-boxes")).toBeNull();
});

/** 各测试单独操作当前媒体轨道、控制订阅和虚拟播放时间。 */
interface Simulation {
  video: HTMLVideoElement;
  show: (timestamp: number) => void;
  send: (packet: Packet | null) => void;
  revoke: () => void;
  requests: Parameters<LiveControl["subscribe"]>[0][];
  stop: () => void;
}

/** 通过真实呈现回调接口驱动单个播放器，允许分析结果早于或迟于对应画面。 */
function playback(mode: Packet["mode"] = "rtc"): Simulation {
  const video = document.createElement("video");
  let present: VideoFrameRequestCallback;
  let receive: Parameters<LiveControl["subscribe"]>[1];
  const requests: Simulation["requests"] = [];
  Object.defineProperty(video, "paused", { value: false });
  video.requestVideoFrameCallback = /** 逐次手动呈现，无实际解码。 */ (callback): number => {
    present = callback;
    return 1;
  };
  video.cancelVideoFrameCallback = vi.fn();
  video.dataset.protocol = mode;
  video.dataset.streamId = "unique";
  const stop = vi.fn(), session = new AbortController();
  const control: LiveControl = {
    id: "control", signal: session.signal, focus: vi.fn(), reject: vi.fn(), media: vi.fn(),
    /** 捕获当前窗口的独立控制消息。 */
    subscribe(request, callback): () => void {
      requests.push(request);
      receive = callback;
      return stop;
    },
  };
  render(<LiveTracking video={video} channel={camera} control={control} />);
  return {
    video, requests, stop,
    /** 只有实际呈现才能释放未来的框。 */
    show(timestamp: number): void {
      act(/** 同步提交本帧。 */ (): void => present(performance.now(), {
        presentedFrames: 1, presentationTime: performance.now(), expectedDisplayTime: performance.now(),
        width: 848, height: 480, rtpTimestamp: mode === "rtc" ? timestamp : undefined, mediaTime: timestamp / 90000,
      }));
    },
    /** 推送到已登记的机位追踪监听器。 */
    send(packet: Packet | null): void {
      act(/** 触发同步层。 */ (): void => receive({ op: "tracks", id: requests.at(-1)!.id, tracks: packet }));
    },
    /** 控制层销毁整条连接，本窗立即释放订阅。 */
    revoke(): void { act(/** 撤销本轮连接。 */ (): void => session.abort()); },
  };
}

it("控制消息与播放时钟一一绑定，未来消息延迟生效，同帧校正即时覆盖，空场移除且乱序不会复活",
  /** 持续观察 5 FPS 采样时隙及空帧后的迟到包。 */ (): void => {
    const { show, send, requests } = playback();
    show(4999);
    expect(requests).toEqual([{ op: "tracks", id: expect.any(String), channel: "a", version: camera.version, stream: "unique" }]);
    send(first);
    expect(screen.queryByTestId("tracking-boxes")).toBeNull();
    show(5000);
    const boxes = screen.getByTestId("tracking-boxes");
    const rect = boxes.querySelector("rect");
    expect(Number(rect?.getAttribute("width"))).toBeCloseTo(600);
    expect(rect).toHaveAttribute("fill", "none");
    expect(boxes.querySelector("line")).toBeNull();
    expect(screen.getByText("#017")).toBeVisible();
    show(22500);
    expect(screen.getByText("#017")).toBeVisible();
    send({ ...first, stamp: 23000, boxes: [] });
    send({ ...first, stamp: 5000, boxes: [[.3, .3, .9, .9, 17]] });
    expect(rect).toHaveAttribute("x", "300");
    show(23000);
    expect(screen.queryByText("#017")).toBeNull();
    expect(screen.getByTestId("tracking-synced")).toBeVisible();
    expect(screen.queryByText(/采样无人|本帧无人/)).toBeNull();
    send({ ...first, stamp: 22999 });
    expect(screen.queryByTestId("tracking-boxes")).toBeNull();
    expect(requests).toHaveLength(1);
  });

it("新追踪代次清除旧缓冲，迟到旧代和旧版包不会复活同一个数字", (): void => {
  const { show, send } = playback();
  show(5000);
  send(measured("strong", "run:1"));
  const original = screen.getByText("#017");
  send(measured("weak", "run:2", 23000));
  expect(screen.queryByText("#017")).toBeNull();
  send(measured("strong", "run:1", 24000));
  show(23000);
  expect(screen.getByText("#017")).not.toBe(original);
  expect(screen.getByTestId("tracking-synced")).toHaveAttribute("data-tracking-segment", "run:2");
  expect(screen.getByTestId("tracking-boxes").querySelector("rect")).toHaveAttribute("data-evidence", "weak");
  send({ ...first, stamp: 23000 });
  expect(screen.queryByText("#017")).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent("分析暂不可用");
});

it("按播放连接区分空场、对时窗口、帧龄、服务中断和画面冻结，仅记录减少量并在撤权时清除",
  /** 同一空场多次呈现不得重复记账，同时检查诊断字段中不包含轨迹或坐标。 */
  (): void => {
    const { video, show, send, revoke } = playback();
    show(5000);
    send(first);
    send({ ...first, boxes: [] });
    show(9000);
    send({ ...first, stamp: 9000 });
    show(31500);
    show(32000);
    send({ ...first, stamp: 32000, ageMs: 900 });
    act(/** 帧龄先于视频冻结超时。 */ (): void => { vi.advanceTimersByTime(101); });
    send({ ...first, stamp: 32000 });
    send(null);
    send({ ...first, stamp: 32000 });
    act(/** 无后续呈现。 */ (): void => { vi.advanceTimersByTime(300); });
    expect(JSON.parse(video.dataset.trackingDrops!)).toEqual({
      observed: 1, window: 1, expired: 1, stalled: 1, unavailable: 1,
    });
    revoke();
    expect(video.dataset.trackingDrops).toBeUndefined();
  });

it("兼容流按实际媒体时钟取最近观测，超时、暂停、撤权和换源都不能沿用旧框",
  /** 虚拟等待 100 ms 即超过这张旧图的总帧龄。 */ (): void => {
    const { video, show, send, revoke, stop } = playback("mse");
    show(90000);
    send({ ...first, mode: "mse", stamp: 90000, ageMs: 900 });
    expect(screen.getByText("#017")).toBeVisible();
    act(/** 即使不再提交视频帧也要按时清除。 */ (): void => { vi.advanceTimersByTime(101); });
    expect(screen.queryByText("#017")).toBeNull();
    show(94500);
    send({ ...first, mode: "mse", stamp: 94500 });
    expect(screen.getByText("#017")).toBeVisible();
    act(/** 主动停止。 */ (): void => { video.dispatchEvent(new Event("pause")); });
    expect(screen.queryByText("#017")).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);
    show(99000);
    send({ ...first, mode: "mse", stamp: 99000 });
    expect(screen.getByText("#017")).toBeVisible();
    send(null);
    expect(screen.queryByText("#017")).toBeNull();
    send({ ...first, mode: "mse", stamp: 99000 });
    video.dataset.streamId = "other";
    show(99100);
    expect(screen.queryByText("#017")).toBeNull();
    revoke();
    expect(video.cancelVideoFrameCallback).toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(2);
  });

it("授权中止或呈现停止后，即使相同时间戳仍在帧龄内也不能残留",
  /** 即使媒体层尚未来得及卸载，也要独立清理。 */ (): void => {
    const { show, send, revoke } = playback();
    show(5000);
    send(first);
    expect(screen.getByText("#017")).toBeVisible();
    act(/** 画面冻结守卫短于帧龄。 */ (): void => { vi.advanceTimersByTime(300); });
    expect(screen.queryByText("#017")).toBeNull();
    show(7000);
    send({ ...first, stamp: 7000 });
    expect(screen.getByText("#017")).toBeVisible();
    revoke();
    expect(screen.queryByText("#017")).toBeNull();
    send(first);
    expect(screen.queryByText("#017")).toBeNull();
  });

it("兼容流缓冲时清屏，实测到达后只在新画面呈现时恢复，复用原订阅",
  /** 模拟多次缓冲，画面未恢复期间任何框都不得上屏。 */ (): void => {
    const { video, requests, show, send, stop } = playback("mse");
    show(90000);
    send({ ...first, mode: "mse", stamp: 90000 });
    expect(screen.getByText("#017")).toBeVisible();
    for (const stamp of [94500, 99000]) {
      act(/** 播放器进入短暂缓冲。 */ (): void => { video.dispatchEvent(new Event("waiting")); });
      expect(screen.queryByText("#017")).toBeNull();
      send({ ...first, mode: "mse", stamp });
      expect(screen.queryByText("#017")).toBeNull();
      show(stamp);
      expect(screen.getByText("#017")).toBeVisible();
    }
    expect(stop).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });
