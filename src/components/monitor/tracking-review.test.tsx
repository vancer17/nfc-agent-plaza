import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TrackingReview, trackingReviewSchema } from "./tracking-review";

/** 合成JPEG尺寸头只验证导入边界；UI显式触发加载，不冒充可用实拍。 */
function jpeg(width: number, height: number): string {
  return "data:image/jpeg;base64," + btoa(String.fromCharCode(
    255, 216, 255, 192, 0, 11, 8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 17, 0, 255, 217,
  ));
}
const image = jpeg(544, 320);
afterEach(() => vi.useRealTimers());

/** 每个核查候选、轨迹和支持帧使用同一来源，测试不把合成图当现场真值。 */
function fixture() {
  return {
    schema: "tracking-review-v3", revision: "a".repeat(64), mode: "frozen", inputDigest: "",
    manifestDigest: "",
    window: { start: 10, reviewStart: 10, end: 20, timingDigest: "" },
    channels: { a: { label: "测试机位", ruleVersion: "p1.test", positionVerified: false, sourceSize: [1920, 1080] } },
    frames: [{ channel: "a", epoch: "source", seq: 1, at: 10, deliveryMonoNs: null, pts: { num: "0", den: 1 }, status: "observed",
      image, imageSize: [544, 320], boxes: [[.1, .1, .5, .9, 1]], analysisVersion: 2,
      trace: { businessAt: 10, segment: "source:run:1", candidates: [[.1, .1, .5, .9, .3]],
        tracks: [{ id: 1, candidate: 0, score: .3, positionValid: false, evidence: "weak" }] },
      tracking: { segment: "source:run:1", source: { num: "0", den: 1 }, observations: [{ id: 1, evidence: "weak" }] } }],
    events: [], summary: [],
  };
}

describe("隔离候选核查包", () => {
  it("保留弱实测、源PTS和段身份，拒绝缺失证据或换帧", () => {
    expect(trackingReviewSchema.safeParse(fixture()).success).toBe(true);
    const wrong = fixture();
    wrong.frames[0].tracking.source.num = "1";
    expect(trackingReviewSchema.safeParse(wrong).success).toBe(false);
    const missing = fixture();
    missing.frames[0].tracking.observations = [];
    expect(trackingReviewSchema.safeParse(missing).success).toBe(false);
  });
  it("拒绝网络图像和未登记机位，缺测不能保留旧框", () => {
    const remote = fixture();
    remote.frames[0].image = "https://example.com/person.jpg";
    expect(trackingReviewSchema.safeParse(remote).success).toBe(false);
    const unknown = fixture();
    unknown.frames[0].channel = "other";
    expect(trackingReviewSchema.safeParse(unknown).success).toBe(false);
    unknown.frames[0].channel = "constructor";
    expect(trackingReviewSchema.safeParse(unknown).success).toBe(false);
    const lost = fixture();
    lost.frames[0].status = "unavailable";
    expect(trackingReviewSchema.safeParse(lost).success).toBe(false);
  });
  it("缺测保留原图但没有分析证据，不能冒充有效空场", () => {
    const data = fixture();
    const { tracking, analysisVersion, trace, ...imageOnly } = data.frames[0];
    const unavailable = { ...imageOnly, status: "unavailable", boxes: [] };
    expect(trackingReviewSchema.safeParse({ ...data, frames: [unavailable] }).success).toBe(true);
    expect(trackingReviewSchema.safeParse({ ...data, frames: [{ ...unavailable, status: "observed" }] }).success).toBe(false);
    expect(trackingReviewSchema.safeParse({ ...data, frames: [{ ...unavailable, tracking, analysisVersion }] }).success).toBe(false);
    expect(trackingReviewSchema.safeParse({ ...data, frames: [{ ...unavailable, trace }] }).success).toBe(false);
  });
  it("拒绝截断JPEG与任意画幅，不把坏图解读为同源证据", () => {
    for (const bad of ["data:image/jpeg;base64,/9j/", "data:image/jpeg;base64,=", image.slice(0, -4),
      "data:image/jpeg;base64," + btoa(String.fromCharCode(255, 216, 255, 192, 0, 11, 8, 255, 255, 255, 255, 1, 1, 17, 0, 255, 217))]) {
      const data = fixture(); data.frames[0].image = bad;
      expect(trackingReviewSchema.safeParse(data).success).toBe(false);
    }
  });
  it("逐帧等JPEG加载才显示框，缺测清框且到末帧后可一次重新播放", () => {
    vi.useFakeTimers();
    const data = fixture();
    const next = { ...data.frames[0], seq: 2, at: 10.2, pts: { num: "1", den: 5 },
      trace: { ...data.frames[0].trace, businessAt: 10.2 },
      tracking: { ...data.frames[0].tracking, source: { num: "1", den: 5 } } };
    const missing = { channel: "a", epoch: "source", seq: 3, at: 10.4, deliveryMonoNs: null,
      pts: { num: "2", den: 5 }, status: "unavailable",
      image, imageSize: [544, 320], boxes: [] };
    render(<TrackingReview initialData={{ ...data, frames: [data.frames[0], next, missing] }} />);
    expect(screen.queryByTestId("tracking-boxes")).toBeNull();
    fireEvent.load(screen.getByRole("img", { hidden: true }));
    expect(screen.getByTestId("tracking-boxes").querySelector("rect")).toHaveAttribute("data-evidence", "weak");
    fireEvent.click(screen.getByRole("button", { name: "下一帧" }));
    expect(screen.queryByTestId("tracking-boxes")).toBeNull();
    fireEvent.load(screen.getByRole("img", { hidden: true }));
    expect(screen.getByTestId("tracking-boxes")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    act(() => vi.advanceTimersByTime(201));
    fireEvent.load(screen.getByRole("img", { hidden: true }));
    expect(screen.getByText("分析缺测")).toBeVisible();
    expect(screen.queryByTestId("tracking-boxes")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    expect(screen.getByRole("button", { name: "暂停" })).toBeVisible();
    act(() => vi.advanceTimersByTime(201));
    expect(screen.getByAltText("核查源帧 2")).toBeInTheDocument();
  });
  it("核对高清源尺寸、JPEG实际尺寸并支持原像素细节查看", () => {
    const data = fixture();
    data.frames[0].image = jpeg(1920, 1080);
    expect(trackingReviewSchema.safeParse(data).success).toBe(false);
    data.frames[0].imageSize = [1920, 1080];
    expect(trackingReviewSchema.safeParse(data).success).toBe(true);
    render(<TrackingReview initialData={data} />);
    expect(screen.getByText("源画幅 1920 × 1080 · 核查图 1920 × 1080 · 原画幅")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "原像素查看" }));
    expect(screen.getByRole("button", { name: "适应窗口" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("同源帧与候选结果")).toHaveStyle({ width: "1920px", aspectRatio: "1920 / 1080" });
    data.frames[0].image = jpeg(1280, 720);
    data.frames[0].imageSize = [1280, 720];
    expect(trackingReviewSchema.safeParse(data).success).toBe(false);
  });
  it("迟到的前一次文件读取不能覆盖用户后选的核查包", async () => {
    let finish!: (text: string) => void;
    const first = new File(["first"], "first.json");
    Object.defineProperty(first, "text", { value: () => new Promise<string>((resolve) => { finish = resolve; }) });
    const second = new File(["second"], "second.json");
    const data = fixture(); data.channels.a.label = "后选的机位";
    Object.defineProperty(second, "text", { value: async () => JSON.stringify(data) });
    render(<TrackingReview />);
    const input = screen.getByLabelText("打开核查包");
    fireEvent.change(input, { target: { files: [first] } });
    await act(async () => { fireEvent.change(input, { target: { files: [second] } }); });
    expect(screen.getByText(/后选的机位/)).toBeVisible();
    await act(async () => finish(JSON.stringify(fixture())));
    expect(screen.getByText(/后选的机位/)).toBeVisible();
    expect(screen.queryByText(/测试机位/)).toBeNull();
  });
  it("拒绝伪造候选对应和事件支持帧，允许记录交付墙钟抖动", () => {
    const data = fixture();
    const event = { channel: "a", key: "view-a", kind: "visible", at: 10, seconds: 0,
      evidence: { trackId: 1, observedAt: 10, triggeredAt: 10.2, reason: "missing", frame: 0 } };
    expect(trackingReviewSchema.safeParse({ ...data, events: [event] }).success).toBe(true);
    expect(trackingReviewSchema.safeParse({ ...data, events: [{ ...event, evidence: { ...event.evidence, frame: 2 } }] }).success).toBe(false);
    data.frames[0].trace.tracks[0].candidate = 1;
    expect(trackingReviewSchema.safeParse(data).success).toBe(false);
    data.frames[0].trace.tracks[0].candidate = 0;
    const later = { ...data.frames[0], seq: 2, at: 9.9 };
    expect(trackingReviewSchema.safeParse({ ...data, frames: [data.frames[0], later] }).success).toBe(true);
  });
  it("展示候选分数、预热范围和片段口径，事件可跳转支持帧", () => {
    const data = fixture();
    data.window.reviewStart = 10.5;
    const event = { channel: "a", key: "view-a", kind: "visible", at: 10, seconds: 0,
      evidence: { trackId: 1, observedAt: 10, triggeredAt: 10.2, reason: "missing", frame: 0 } };
    render(<TrackingReview initialData={{ ...data, events: [event] }} />);
    expect(screen.getByText("0.300")).toBeVisible();
    expect(screen.getByText("固定预热帧 · 不纳入事件计分")).toBeVisible();
    expect(screen.getByText(/visible_count 表示连续可见片段数/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "visible · #1 · 查看支持帧 1" }));
    expect(screen.getByAltText("核查源帧 1")).toBeInTheDocument();
  });
});
