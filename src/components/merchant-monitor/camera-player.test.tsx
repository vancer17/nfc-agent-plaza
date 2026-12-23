/** 工作台播放器生命周期。用虚拟时钟、浏览器媒体桩和协商响应驱动真实组件，不连接摄像头。 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AnalysisFrame } from "@/domain/monitor-analysis";
import { CameraPlayer, WebRTCPlayer } from "./camera-player";

const camera = { id: "one", name: "前门", group: "入口", enabled: true, sourceId: "door" };

/** 推进连接、看门和退避计时器，同时等待协议处理的微任务。 */
async function tick(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

/** 构建独立的单机位环境，可在初次协商前指定错误或延迟响应。 */
function setup(frameCounter = true) {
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
    ontrack: ((event: { track: object }) => void) | null = null;
    addTransceiver = vi.fn();
    createOffer = vi.fn().mockResolvedValue(this.localDescription);
    setLocalDescription = vi.fn().mockResolvedValue(undefined);
    close = close;
    /** 收到应答才交付媒体轨道，便于检测卸载后的迟到协商。 */
    async setRemoteDescription(answer: RTCSessionDescriptionInit): Promise<void> {
      accepted(answer);
      this.ontrack?.({ track: {} });
    }
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const { unmount } = render(<WebRTCPlayer shopId="shop" camera={camera} quality="main" onLocked={onLocked} />);
  const video = screen.getByLabelText<HTMLVideoElement>("前门实时画面");
  const progress = { totalVideoFrames: 0 };
  Object.defineProperties(video, {
    readyState: { value: 2 },
    // 浏览器即使没有收到新帧，媒体时钟也可能继续增加。
    currentTime: { get: () => performance.now() / 1000 },
    getVideoPlaybackQuality: { value: frameCounter ? () => progress : undefined },
  });
  return { video, progress, unmount, fetchOffer, close, accepted, onLocked };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 视频墙没有任何已发布规则，首帧包含一条已确认的行人轨迹。 */
const live: AnalysisFrame = {
  session: "door", sequence: 12, at: 1735000123456, width: 1280, height: 720, image: "/9j/2Q==",
  tracks: [{ id: 3, x: .25, y: .75, box: [.125, .25, .375, .75], trail: [[.2, .7], [.25, .75]] }],
  stats: null, applied: null,
};

it("默认绘制同帧行人框、编号、脚点和轨迹，下一帧无人时清空并显示零，离开时终止订阅", async () => {
  vi.useFakeTimers();
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(live))
    .mockResolvedValueOnce(Response.json({ ...live, sequence: 13, image: "AAAA", tracks: [] }))
    .mockReturnValue(new Promise(() => {}));
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("Image", class { decode = vi.fn().mockResolvedValue(undefined); });
  const { unmount } = render(<CameraPlayer shopId="shop" camera={camera} quality="sub" onLocked={vi.fn()} />);
  await tick(0);
  expect(request.mock.calls[0][0]).toBe("/api/merchant/shops/shop/monitor/cameras/one/analysis");
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({ mode: "live" });
  const canvas = screen.getByRole("img", { name: "前门实时画面" });
  const person = screen.getByLabelText("轨迹 3");
  expect(person.querySelector("rect")).toHaveAttribute("width", "320");
  expect(person.querySelector("circle")).toHaveAttribute("cy", "540");
  expect(person.querySelector("polyline")).toBeInTheDocument();
  expect(person).toHaveTextContent("#3");
  expect(screen.getByText("识别 1 人")).toBeVisible();
  await tick(50);
  expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({
    mode: "live", after: { session: "door", sequence: 12 },
  });
  expect(canvas.querySelector("image")).toHaveAttribute("href", "data:image/jpeg;base64,AAAA");
  expect(screen.queryByLabelText("轨迹 3")).toBeNull();
  expect(screen.getByText("识别 0 人")).toBeVisible();
  await tick(50);
  unmount();
  expect(request.mock.calls[2][1]?.signal?.aborted).toBe(true);
});

it("分析异常时撤下旧框和人数，恢复 WebRTC 预览，分析恢复后自动重新绘框", async () => {
  vi.useFakeTimers();
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(live))
    .mockResolvedValueOnce(Response.json({ error: "分析任务已满" }, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ ...live, sequence: 21 }));
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("Image", class { decode = vi.fn().mockResolvedValue(undefined); });
  const { container } = render(<CameraPlayer shopId="shop" camera={camera} quality="main" onLocked={vi.fn()} />);
  await tick(0);
  expect(screen.getByText("识别 1 人")).toBeVisible();
  await tick(50);
  expect(screen.queryByText(/识别 \d+ 人/)).toBeNull();
  expect(screen.queryByLabelText("轨迹 3")).toBeNull();
  expect(container.querySelector("video")).toBeInTheDocument();
  expect(screen.getByTitle("分析任务已满")).toHaveTextContent("自动重试");
  await tick(3000);
  expect(screen.getByLabelText("轨迹 3")).toBeInTheDocument();
  expect(container.querySelector("video")).toBeNull();
});

it("媒体时钟空转时按实际帧数判断中断，清掉旧画面再重连，恢复直播后卸载释放资源", async () => {
  const { video, progress, unmount, fetchOffer, close } = setup();
  progress.totalVideoFrames = 12;
  await tick(1000);
  expect(screen.getByText("直播 · 主码流")).toBeVisible();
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
  expect(screen.getByText("直播 · 主码流")).toBeVisible();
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
  expect(screen.getByText("直播 · 主码流")).toBeVisible();
  expect(fetchOffer).toHaveBeenCalledTimes(1);
});

it("网关连续失败时延长重试间隔，401 立即通知锁定并停止后续协商", async () => {
  const { fetchOffer, onLocked } = setup();
  fetchOffer.mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  await tick(0);
  expect(screen.getByRole("status")).toHaveTextContent("网关不可用");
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
