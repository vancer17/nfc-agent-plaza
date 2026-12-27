/** 工作台播放器生命周期。用虚拟时钟、浏览器媒体桩和协商响应驱动真实组件，不连接摄像头。 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AnalysisItem, AnalysisRule } from "@/domain/monitor-analytics";
import { AnalysisFeed, type Layers } from "./analysis-feed";
import * as drawing from "./analysis-drawing";
import type { ReportHeat } from "./analysis-overlay";
import { CameraPlayer } from "./camera-player";

const camera = { id: "one", name: "前门", group: "入口", enabled: true, sourceId: "door" };

/** 推进连接、看门和退避计时器，同时等待协议处理的微任务。 */
async function tick(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

/** 构建独立的单机位环境，可在初次协商前指定错误或延迟响应。 */
function setup(frameCounter = true, analysis?: { feed: AnalysisFeed; layers: Layers; onHeatState?: ReportHeat }, receiver = {}) {
  vi.useFakeTimers();
  const fetchOffer = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ sdp: "answer" }));
  const close = vi.fn();
  const accepted = vi.fn();
  const onLocked = vi.fn();
  vi.stubGlobal("fetch", fetchOffer);
  vi.stubGlobal("MediaStream", class {});
  vi.stubGlobal("RTCPeerConnection", class {
    iceGatheringState = "complete";
    localDescription = { type: "offer", sdp: "offer" };
    ontrack: ((event: { track: object; receiver: object }) => void) | null = null;
    addTransceiver = vi.fn();
    createOffer = vi.fn().mockResolvedValue(this.localDescription);
    setLocalDescription = vi.fn().mockResolvedValue(undefined);
    close = close;
    /** 收到应答才交付媒体轨道，便于检测卸载后的迟到协商。 */
    async setRemoteDescription(answer: RTCSessionDescriptionInit): Promise<void> {
      accepted(answer);
      this.ontrack?.({ track: {}, receiver });
    }
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const { unmount, rerender } = render(<CameraPlayer shopId="shop" camera={camera} quality="main"
    onLocked={onLocked} analysis={analysis} />);
  const video = screen.getByLabelText<HTMLVideoElement>("前门实时画面");
  const progress = { totalVideoFrames: 0 };
  Object.defineProperties(video, {
    readyState: { value: 2 },
    // 浏览器即使没有收到新帧，媒体时钟也可能继续增加。
    currentTime: { get: () => performance.now() / 1000 },
    getVideoPlaybackQuality: { value: frameCounter ? () => progress : undefined },
  });
  return { video, progress, unmount, rerender, fetchOffer, close, accepted, onLocked };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("支持播放缓冲的接收器只在接到轨道时设置目标，无需开启分析", async () => {
  const receiver = { jitterBufferTarget: null };
  const { video, unmount } = setup(true, undefined, receiver);
  await tick(1);
  expect(receiver.jitterBufferTarget).toBe(100);
  expect(video.play).toHaveBeenCalledOnce();
  unmount();
});

it("切换热力或更新名称时保留检测框、机位人数和媒体会话", async () => {
  const feed = new AnalysisFeed();
  const subscribe = vi.spyOn(feed, "subscribe");
  const layers: Layers = { boxes: true, regions: true, counts: true, heat: "off" };
  const onHeatState = vi.fn();
  const { video, progress, rerender, close, onLocked, fetchOffer } = setup(true, { feed, layers, onHeatState });
  const rule: AnalysisRule = {
    cameraId: camera.id, sourceId: camera.sourceId, revision: 1, enabled: true, quality: "main", fps: 5,
    zones: [{ key: "z", label: "区域 1", polygon: [[0, 0], [1, 0], [0, 1]] }],
    door: { line: [[0, .5], [1, .5]], inside: [[0, 0], [1, 0], [1, .5]], outside: [[0, 1], [1, 1], [1, .5]] },
  };
  const item: AnalysisItem = {
    cameraId: camera.id, sourceId: camera.sourceId, revision: 1, streamEpoch: "one", quality: "main",
    seq: 0, rtpTimestamp: 10000, ageMs: 150, status: "ok", boxes: [
      { trackId: 17, xyxy: [.5, 0, 1, 1], score: .9 }, { trackId: 56, xyxy: [0, 0, .4, 1], score: .7 },
    ],
    summary: { current: 2, entries: 10, exits: 8, zones: [] },
    heat: { width: 34, height: 20, dwell: Array(680).fill(1), passages: Array(680).fill(2), validSeconds: 60 },
    dayHeat: { width: 34, height: 20, dwell: Array(680).fill(4), validSeconds: 120 },
  };
  const boxes = vi.spyOn(drawing, "paintBoxes").mockImplementation(() => {});
  const areas = vi.spyOn(drawing, "paintRules").mockImplementation(() => {});
  const heat = vi.spyOn(drawing, "paintHeat").mockImplementation(() => {});
  vi.spyOn(drawing, "resizeLayer").mockImplementation(() => {});
  let callback: VideoFrameRequestCallback;
  const cancel = vi.fn();
  let width = 640;
  Object.defineProperties(video, {
    clientWidth: { get: () => width }, clientHeight: { value: 640 }, videoWidth: { value: 1280 }, videoHeight: { value: 720 },
    cancelVideoFrameCallback: { value: cancel },
    requestVideoFrameCallback: { value: (fn: VideoFrameRequestCallback) => { callback = fn; return 1; } },
  });
  progress.totalVideoFrames = 1;
  await tick(1000);
  // 尚未配置分析时也要将高亮框定位在有效画面。
  const rect = video.nextElementSibling!;
  expect(rect).toHaveStyle({ left: "0px", top: "140px", width: "640px", height: "360px" });
  const pixels = rect.querySelector("canvas")!;
  feed.configure({ version: 1, cameras: [rule] });
  callback!(performance.now(), { rtpTimestamp: 10000, width: 1280, height: 720, mediaTime: 1, presentedFrames: 1,
    presentationTime: 0, expectedDisplayTime: 0 });
  feed.publish([item]);
  expect(boxes).toHaveBeenCalledExactlyOnceWith(expect.any(HTMLCanvasElement), item.boxes, new Map([[56, 1], [17, 2]]));
  expect(areas).toHaveBeenCalledOnce();
  expect(pixels).not.toBeVisible();
  const badge = screen.getByText(/当前 2 人 · 今日进 10 出 8/);
  // 更新设备名及区域名，并模拟本地保存后又收到服务端推送的相同配置。
  const renamed = { ...rule, zones: [{ ...rule.zones[0], label: "新品区" }] };
  rerender(<CameraPlayer shopId="shop" camera={{ ...camera, name: "摄像头 01" }}
    quality="main" onLocked={onLocked} analysis={{ feed, layers, onHeatState }} />);
  expect(screen.getByLabelText("摄像头 01实时画面")).toBe(video);
  feed.configure({ version: 2, cameras: [renamed] });
  feed.configure({ version: 2, cameras: [structuredClone(renamed)] });
  expect(feed.presented(camera.id)?.rule.zones[0].label).toBe("新品区");
  expect(feed.presented(camera.id)?.summary).toBe(item.summary);
  expect(feed.presented(camera.id)?.numbers).toEqual(new Map([[56, 1], [17, 2]]));
  expect(badge).toBeVisible();
  expect(screen.getByText("直播")).toBeVisible();
  expect(screen.queryByText(/码流/)).not.toBeInTheDocument();
  /** 模拟切换热力及其他控件引起的父组件重绘。 */
  function switchHeat(mode: Layers["heat"]): void {
    rerender(<CameraPlayer shopId="shop" camera={camera} quality="main" onLocked={onLocked}
      analysis={{ feed, onHeatState, layers: { ...layers, heat: mode } }} />);
  }
  expect(onHeatState.mock.calls).toEqual([[camera.id, "available"]]);
  switchHeat("dwell");
  expect(onHeatState).toHaveBeenLastCalledWith(camera.id, "visible");
  expect(pixels).toBeVisible();
  expect(heat).toHaveBeenLastCalledWith(pixels, item.heat, "dwell");
  switchHeat("passages");
  expect(heat).toHaveBeenLastCalledWith(pixels, item.heat, "passages");
  switchHeat("passages");
  expect(heat).toHaveBeenCalledTimes(2);
  switchHeat("daily");
  expect(heat).toHaveBeenLastCalledWith(pixels, item.dayHeat, "dwell");
  expect(pixels).toBeVisible();
  switchHeat("off");
  expect(onHeatState).toHaveBeenCalledTimes(3);
  expect(onHeatState).toHaveBeenLastCalledWith(camera.id, "available");
  expect(pixels).not.toBeVisible();
  expect(badge).toBeVisible();
  expect(subscribe).toHaveBeenCalledOnce();
  expect(boxes).toHaveBeenCalledOnce();
  expect(areas).toHaveBeenCalledOnce();
  expect(cancel).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(fetchOffer).toHaveBeenCalledOnce();
  // 画格变小只精简标签。切换指标不能延长一帧观测的有效期。
  width = 240;
  video.dispatchEvent(new Event("resize"));
  expect(badge).toHaveTextContent(/^2 人$/);
  expect(rect).toHaveStyle({ top: "252.5px", width: "240px", height: "135px" });
  await tick(1851);
  switchHeat("daily");
  expect(pixels).not.toBeVisible();
  expect(badge).not.toBeVisible();
  expect(screen.getByText("分析延迟")).toBeVisible();
});

it("方向未确认或缺测不报进出数字，部分时段只显示已确认数据", async () => {
  const feed = new AnalysisFeed();
  const layers: Layers = { boxes: false, regions: false, counts: true, heat: "off" };
  const { video, progress, fetchOffer } = setup(true, { feed, layers });
  Object.defineProperties(video, { clientWidth: { value: 640 } });
  progress.totalVideoFrames = 12;
  await tick(1000);
  const rule: AnalysisRule = {
    cameraId: camera.id, sourceId: camera.sourceId, revision: 1, enabled: true, quality: "main", fps: 5, zones: [],
    door: { line: [[0, .5], [1, .5]], inside: [[0, 0], [1, 0], [1, .5]], outside: [[0, 1], [1, 1], [1, .5]] },
  };
  feed.configure({ version: 1, cameras: [rule] });
  for (const [seq, doorStatus] of (["unreliable", "empty", "partial", "ok"] as const).entries()) {
    feed.publish([{
      cameraId: camera.id, sourceId: camera.sourceId, revision: 1, streamEpoch: "one", quality: "main",
      seq, rtpTimestamp: 10000 + seq * 18000, ageMs: 150, status: "ok", boxes: [],
      summary: { current: 0, entries: 10, exits: 8, zones: [], doorStatus },
    }]);
    const badge = screen.getByText(/当前 0 人/);
    if (doorStatus === "partial") expect(badge).toHaveTextContent("已确认进 10 出 8");
    else if (doorStatus === "ok") expect(badge).toHaveTextContent("今日进 10 出 8");
    else expect(badge).not.toHaveTextContent(/进|出/);
  }
  expect(fetchOffer).toHaveBeenCalledOnce();
});

it("仅在对应视频帧绘制，过期、空场、丢时钟和停分析都不重建播放", /** 跟踪框由独立观测服务控制。 */ async () => {
  const feed = new AnalysisFeed();
  const layers: Layers = { boxes: true, regions: false, counts: true, heat: "off" };
  const { video, progress, rerender, close, onLocked, fetchOffer } = setup(true, { feed, layers });
  const rule: AnalysisRule = {
    cameraId: camera.id, sourceId: camera.sourceId, revision: 1, enabled: true, quality: "main", zones: [], fps: 5,
  };
  const item: AnalysisItem = {
    cameraId: camera.id, sourceId: camera.sourceId, revision: 1, streamEpoch: "one", quality: "main",
    seq: 0, rtpTimestamp: 10000, ageMs: 200, status: "ok", boxes: [{ trackId: 17, xyxy: [0, 0, 1, 1], score: .9 }],
    summary: { current: 1, entries: 1, exits: 0, zones: [] },
  };
  const paint = vi.spyOn(drawing, "paintBoxes").mockImplementation(/** 只观察绘制输入。 */ () => {});
  const resize = vi.spyOn(drawing, "resizeLayer").mockImplementation(/** 不需要真实像素。 */ () => {});
  let present: (timestamp?: number) => void;
  const cancel = vi.fn();
  Object.defineProperties(video, {
    clientWidth: { value: 640 }, clientHeight: { value: 360 }, videoWidth: { value: 640 }, videoHeight: { value: 360 },
    cancelVideoFrameCallback: { value: cancel },
    requestVideoFrameCallback: {
      /** 控制下一次浏览器实际呈现的帧。 */
      value(callback: VideoFrameRequestCallback): number {
        present = /** 无时间戳时模拟无法获得 RTP 的浏览器。 */ rtpTimestamp => callback(performance.now(), {
          rtpTimestamp, width: 640, height: 360, mediaTime: 1, presentedFrames: 1, presentationTime: 0, expectedDisplayTime: 0,
        });
        return 1;
      },
    },
  });
  progress.totalVideoFrames = 24;
  await tick(1000);
  expect(resize).not.toHaveBeenCalled();
  feed.configure({ version: 1, cameras: [{ ...rule, quality: "sub" }] });
  feed.publish([{ ...item, quality: "sub" }]);
  expect(screen.getByText("请切换到分析画面")).toBeVisible();
  expect(resize).not.toHaveBeenCalled();
  feed.configure({ version: 1, cameras: [rule] });
  const media = video.srcObject;
  present!(9900);
  feed.publish([item]);
  expect(paint).not.toHaveBeenCalled();
  present!(10000);
  expect(paint).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), item.boxes, new Map([[17, 1]]));
  expect(feed.presented(camera.id)?.summary).toEqual(item.summary);
  expect(feed.presented(camera.id)?.numbers).toEqual(new Map([[17, 1]]));
  const held: AnalysisItem = { ...item, seq: 1, rtpTimestamp: 28000, boxes: [{ ...item.boxes[0], state: "held" }] };
  feed.publish([held]);
  expect(feed.presented(camera.id)?.recent).toBe(false);
  present!(28000);
  expect(paint).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), held.boxes, new Map([[17, 1]]));
  expect(screen.getByText("最近 1 人")).toBeVisible();
  expect(feed.presented(camera.id)?.recent).toBe(true);
  // 重绘不能延长遮挡框的有效期。
  await tick(100);
  video.dispatchEvent(new Event("resize"));
  await tick(200);
  expect(paint).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), []);
  expect(screen.getByText("最近 1 人")).toBeVisible();
  expect(feed.presented(camera.id)?.recent).toBe(true);
  const weak: AnalysisItem = { ...item, seq: 2, rtpTimestamp: 46000,
    boxes: [{ ...item.boxes[0], score: .4, state: "weak" }] };
  feed.publish([weak]);
  expect(feed.presented(camera.id)?.recent).toBe(true);
  present!(46000);
  expect(paint).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), weak.boxes, new Map([[17, 1]]));
  const empty = { ...item.summary!, current: 0 };
  feed.publish([{ ...item, seq: 3, rtpTimestamp: 64000, boxes: [], summary: empty }]);
  // 提前到达的空场不能把当前画面的卡片、详情或序号提前清零。
  expect(screen.getByText("当前 1 人")).toBeVisible();
  expect(feed.presented(camera.id)?.recent).toBe(false);
  expect(feed.presented(camera.id)?.summary?.current).toBe(1);
  present!(64000);
  expect(paint).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), [], new Map());
  expect(screen.getByText("当前 0 人")).toBeVisible();
  expect(feed.presented(camera.id)?.summary).toEqual(empty);
  expect(feed.presented(camera.id)?.numbers).toEqual(new Map());
  present!();
  expect(screen.getByText(/画面分析暂未同步/)).toBeVisible();
  expect(screen.getByText(/最近 0 人/)).toBeVisible();
  feed.publish([{ ...item, seq: 4, sourceId: "other" }]);
  expect(screen.queryByText(/最近 0 人/)).toBeNull();
  expect(feed.presented(camera.id)).toBeUndefined();
  feed.clear("分析中断");
  expect(screen.getByText("分析中断")).toBeVisible();
  expect(screen.getByText("直播")).toBeVisible();
  rerender(<CameraPlayer shopId="shop" camera={camera} quality="main" onLocked={onLocked} />);
  await tick(2000);
  expect(cancel).toHaveBeenCalled();
  expect(fetchOffer).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  expect(onLocked).not.toHaveBeenCalled();
  expect(video.srcObject).toBe(media);
});

it("媒体时钟空转时按实际帧数判断中断，清掉旧画面再重连，恢复直播后卸载释放资源", async () => {
  const { video, progress, unmount, fetchOffer, close } = setup();
  progress.totalVideoFrames = 12;
  await tick(1000);
  expect(screen.getByText("直播")).toBeVisible();
  expect(video.srcObject).toBeTruthy();
  await tick(6000);
  expect(close).not.toHaveBeenCalled();
  await tick(1000);
  expect(screen.getByRole("status")).toHaveTextContent("视频中断");
  expect(video.srcObject).toBeNull();
  expect(close).toHaveBeenCalledTimes(1);
  expect(fetchOffer.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await tick(999);
  expect(fetchOffer).toHaveBeenCalledTimes(1);
  progress.totalVideoFrames = 25;
  await tick(1001);
  expect(fetchOffer).toHaveBeenCalledTimes(2);
  expect(screen.getByText("直播")).toBeVisible();
  unmount();
  expect(close).toHaveBeenCalledTimes(2);
  expect(video.srcObject).toBeNull();
  await tick(60000);
  expect(fetchOffer).toHaveBeenCalledTimes(2);
});

it("有帧计数器但始终未收到首帧时等待首次连接超时，不误报直播", async () => {
  const { close } = setup();
  await tick(21000);
  expect(screen.getByRole("status")).toHaveTextContent("正在连接");
  expect(close).not.toHaveBeenCalled();
  await tick(1000);
  expect(screen.getByRole("status")).toHaveTextContent("视频中断");
});

it("浏览器不提供帧计数时退回视频时钟，进度持续变化不重复连接", async () => {
  const { fetchOffer } = setup(false);
  await tick(30000);
  expect(screen.getByText("直播")).toBeVisible();
  expect(fetchOffer).toHaveBeenCalledTimes(1);
});

it("网关连续失败时延长重试间隔，401 立即通知锁定并停止后续协商", async () => {
  const { fetchOffer, onLocked } = setup();
  fetchOffer.mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  await tick(0);
  expect(screen.getByRole("status")).toHaveTextContent("视频服务暂不可用");
  await tick(1000);
  expect(fetchOffer).toHaveBeenCalledTimes(2);
  await tick(1999);
  expect(onLocked).not.toHaveBeenCalled();
  await tick(1);
  expect(onLocked).toHaveBeenCalledTimes(1);
  expect(fetchOffer.mock.calls[2][1]?.signal?.aborted).toBe(true);
  await tick(60000);
  expect(fetchOffer).toHaveBeenCalledTimes(3);
});

it("卸载期间撤销尚未完成的协商，迟到的成功响应不能恢复播放", async () => {
  const { fetchOffer, unmount, close, accepted } = setup();
  const pending = Promise.withResolvers<Response>();
  fetchOffer.mockReturnValueOnce(pending.promise);
  await tick(0);
  unmount();
  expect(close).toHaveBeenCalledTimes(1);
  expect(fetchOffer.mock.calls[0][1]?.signal?.aborted).toBe(true);
  pending.resolve(Response.json({ sdp: "late-answer" }));
  await tick(60000);
  expect(accepted).not.toHaveBeenCalled();
  expect(fetchOffer).toHaveBeenCalledTimes(1);
});
