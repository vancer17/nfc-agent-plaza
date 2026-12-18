/**
 * 商家监控视频守卫。模拟浏览器接收数据、呈现新帧和进入后台三个独立事件，
 * 验证没有重取流、过期画面或旧回调干扰。全程不创建真实网络连接。
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startVideo, type VideoTransport } from "./live-media";
import type { LiveControl } from "./live-control";

/** 单路 WebRTC 协商与浏览器入站统计。 */
class Peer {
  static bytes = 0;
  static closed = vi.fn();
  iceGatheringState = "complete";
  localDescription = { sdp: "synthetic" };
  addTransceiver = vi.fn().mockReturnValue({});
  createOffer = vi.fn().mockResolvedValue(this.localDescription);
  setLocalDescription = vi.fn().mockResolvedValue(undefined);
  close = Peer.closed;
  /** 模拟同一视频接收器的累计流量。 */
  async getStats(): Promise<object[]> {
    return [{ type: "inbound-rtp", bytesReceived: Peer.bytes }];
  }
}

/** 兼容流的有界缓存，仅在测试明确触发时才可握手。 */
class Source {
  static opened?: () => void;
  static isTypeSupported = vi.fn().mockReturnValue(true);
  static end = 0;
  static busy = false;
  /** 保存浏览器的就绪事件入口。 */
  set onsourceopen(open: () => void) { Source.opened = open; }
  /** 模拟单一连续缓冲范围，保留其动态尾部。 */
  addSourceBuffer(): Pick<SourceBuffer, "updating" | "buffered" | "appendBuffer" | "remove"> {
    return {
      updating: Source.busy,
      buffered: {
        length: 1,
        start: /** 片段从起点开始累加。 */ (): number => 0,
        end: /** 当前最新一帧所处的末段时间。 */ (): number => Source.end,
      },
      appendBuffer: vi.fn(),
      remove: vi.fn(),
    };
  }
}

/** 固定一轮浏览器回调，参数依次为视频时间和合成器提交时间。 */
type Emit = (time: number, at?: number) => void;

/** 隔离播放器测试所需的浏览器、网络和呈现事件入口。 */
interface Preview {
  video: HTMLVideoElement;
  handle: ReturnType<typeof startVideo>;
  controller: AbortController;
  media: { close: () => void; onmessage?: (message: { data: unknown }) => void };
  control: LiveControl;
  present: (ratio: number) => void;
  fallback: () => void;
  emit: () => Emit;
}

/** 显式驱动新帧时间与后台状态，使用真实 DOM 视频元素及模拟的传输对象。 */
function preview(mode: VideoTransport = "rtc"): Preview {
  const video = document.createElement("video");
  let frame: VideoFrameRequestCallback | undefined;
  Object.defineProperties(video, {
    videoWidth: { value: 800 },
    videoHeight: { value: 450 },
    requestVideoFrameCallback: {
      value: /** 浏览器每次只登记下一次呈现。 */ (next: VideoFrameRequestCallback): number => {
        frame = next;
        return 1;
      },
    },
    cancelVideoFrameCallback: { value: /** 模拟移除待呈现回调。 */ (): void => { frame = undefined; } },
    play: { value: vi.fn().mockResolvedValue(undefined) },
    pause: { value: vi.fn() },
    load: { value: vi.fn() },
  });
  const controller = new AbortController();
  const media: Preview["media"] = { close: vi.fn() };
  const control: LiveControl = {
    id: "local",
    signal: controller.signal,
    subscribe: vi.fn().mockReturnValue(vi.fn()),
    media: vi.fn().mockReturnValue(media),
    focus: vi.fn(),
    reject: vi.fn(),
  };
  const present = vi.fn(), fallback = vi.fn();
  const handle = startVideo({
    channel: "a", version: "sample", video, mode, control, present, fallback, overloaded: vi.fn(),
    active: /** 单画面始终持有焦点。 */ (): boolean => true,
  });
  /** 保留当次登记的回调，便于模拟迟到的旧合成器事件。 */
  function emit(): Emit {
    const registered = frame;
    if (!registered) throw new Error("视频尚未订阅呈现事件");
    return /** time 为媒体时间，at 为合成器提交时刻。 */ (time: number, at = performance.now()): void =>
      registered(performance.now(), {
        presentationTime: at, expectedDisplayTime: at, presentedFrames: 1, width: 800, height: 450, mediaTime: time,
      });
  }
  return { video, handle, controller, media, control, present, fallback, emit };
}

beforeEach(/** 每个用例只使用独立的合成通道。 */ (): void => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  Peer.closed.mockClear();
  Peer.bytes = Source.end = 0;
  Source.busy = false;
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("RTCRtpReceiver", { getCapabilities: vi.fn() });
  vi.stubGlobal("MediaSource", Source);
  vi.stubGlobal("URL", { createObjectURL: vi.fn().mockReturnValue("blob:fake"), revokeObjectURL: vi.fn() });
});

afterEach(/** 清除测试定时器及浏览器替身。 */ (): void => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Source.opened = undefined;
});

it("后台遮住旧帧，恢复时等新时间戳，未重建 WebRTC",
  /** 同一时间戳和上轮可见期的回调均不能冒充新帧。 */
  async (): Promise<void> => {
    const { handle, emit, present, control, fallback, controller, video } = preview();
    await vi.advanceTimersByTimeAsync(0);
    emit()(1);
    const late = emit();
    handle.visibility(false);
    expect(present).toHaveBeenLastCalledWith(0);
    await vi.advanceTimersByTimeAsync(10000);
    expect(Peer.closed).not.toHaveBeenCalled();
    handle.visibility(true);
    late(2);
    emit()(2, 100);
    emit()(1);
    expect(present).toHaveBeenLastCalledWith(0);
    emit()(3);
    expect(present).toHaveBeenLastCalledWith(16 / 9);
    expect(control.subscribe).toHaveBeenCalledOnce();
    expect(fallback).not.toHaveBeenCalled();
    handle.visibility(false);
    controller.abort();
    handle.visibility(true);
    expect(Peer.closed).toHaveBeenCalledOnce();
    expect(video.hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

it("协商中隐藏时暂停首帧超时，恢复后才提交订阅",
  /** 模拟 ICE 就绪前浏览器已切到另一个应用。 */
  async (): Promise<void> => {
    const { handle, control, fallback } = preview();
    handle.visibility(false);
    await vi.advanceTimersByTimeAsync(4000);
    expect(control.subscribe).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    handle.visibility(true);
    expect(control.subscribe).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4999);
    expect(fallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fallback).toHaveBeenCalledOnce();
  });

it("可见帧超时先遮旧帧，持续收包时保留短暂恢复机会，真正停流后降级",
  /** 合成器恢复呈现时作废旧故障判断，后续独立停流按无进展处理。 */
  async (): Promise<void> => {
    const { emit, present, fallback } = preview();
    await vi.advanceTimersByTimeAsync(0);
    emit()(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(present).toHaveBeenLastCalledWith(0);
    Peer.bytes += 800;
    await vi.advanceTimersByTimeAsync(1200);
    expect(fallback).not.toHaveBeenCalled();
    emit()(2);
    expect(present).toHaveBeenLastCalledWith(16 / 9);
    await vi.advanceTimersByTimeAsync(900);
    expect(fallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(fallback).toHaveBeenCalledOnce();
  });

it("兼容流恢复时跳到最新缓冲段，继续收包却持续解码失败时有限降级",
  /** 过时分片不能揭开遮罩，追加新分片也不能无限续期。 */
  async (): Promise<void> => {
    const { video, handle, media, emit, present, fallback, control } = preview("mse");
    Source.opened?.();
    media.onmessage?.({ data: JSON.stringify({ op: "init", mime: "video/mp4;codecs=avc1" }) });
    emit()(1);
    handle.visibility(false);
    Source.end = 9;
    await vi.advanceTimersByTimeAsync(8000);
    handle.visibility(true);
    expect(video.currentTime).toBeCloseTo(8.85);
    emit()(2);
    expect(present).toHaveBeenLastCalledWith(0);
    emit()(8.9);
    expect(present).toHaveBeenLastCalledWith(16 / 9);
    expect(control.media).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    media.onmessage?.({ data: new ArrayBuffer(12) });
    await vi.advanceTimersByTimeAsync(1999);
    expect(fallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fallback).toHaveBeenCalledOnce();
    expect(media.close).toHaveBeenCalledOnce();
  });

it.each([[32, 1], [1, 4 * 1024 * 1024]])("后台兼容流积压 %i 片、每片 %i 字节后再多一片释放连接",
  /** 协商推迟到前台，保留的健康订阅也必须遵循队列和字节上限。 */
  (count: number, size: number): void => {
    Source.busy = true;
    const { handle, control, media, fallback } = preview("mse");
    handle.visibility(false);
    Source.opened?.();
    expect(control.media).not.toHaveBeenCalled();
    handle.visibility(true);
    media.onmessage?.({ data: JSON.stringify({ op: "init", mime: "video/mp4;codecs=avc1" }) });
    handle.visibility(false);
    for (let i = 0; i < count; i++) media.onmessage?.({ data: new ArrayBuffer(size) });
    expect(media.close).not.toHaveBeenCalled();
    media.onmessage?.({ data: new ArrayBuffer(1) });
    expect(media.close).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledOnce();
    handle.visibility(true);
    expect(control.media).toHaveBeenCalledOnce();
  });
