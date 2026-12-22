/**
 * 实时控制与媒体的浏览器边界测试。模拟传输层事件和视频帧呈现，覆盖同页共享、
 * 热度换订阅、清屏、权限失效与有限回落，不访问摄像头或签发真实票据。
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect, useState, type ComponentProps, type JSX, type ReactNode } from "react";
import { PreviewActivity, PreviewContext } from "./preview-activity";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveControlProvider } from "./live-control";
import { MonitorPlayer } from "./monitor-player";

/** 测试中只观察业务消息的必要字段，不采集 WebRTC 候选。 */
interface Sent {
  op: string;
  id: string;
  channel?: string;
  active?: boolean;
  period?: string;
}

const sockets: FixtureSocket[] = [];
const requests: string[] = [];
const controlId = "test-control-123456789abcd";

/** 由测试控制建连、服务端响应和关闭原因的同步传输边界。 */
class FixtureSocket {
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  sent: Sent[] = [];
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: unknown }) => void;

  /** 保存握手地址用于断言没有携带票据、设备地址或媒体参数。 */
  constructor(public url: URL) {
    sockets.push(this);
  }

  /** 模拟 WebSocket 已打开。 */
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  /** 只接收浏览器发出的 JSON 消息。 */
  send(message: string): void {
    this.sent.push(JSON.parse(message));
  }

  /** 触发控制消息，亦可在订阅解除后模拟迟到回复。 */
  emit(message: object): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  /** 按显式关闭原因触发断链。 */
  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

/** 不打开设备或网络，模拟浏览器具备 H.264 接收和完整 ICE 候选。 */
class FixturePeer {
  iceGatheringState = "complete";
  localDescription = { sdp: "synthetic-offer" };
  addTransceiver = vi.fn().mockReturnValue({});
  createOffer = vi.fn().mockResolvedValue(this.localDescription);
  setLocalDescription = vi.fn().mockResolvedValue(undefined);
  setRemoteDescription = vi.fn().mockResolvedValue(undefined);
  close = vi.fn();
}

/** 模拟兼容流解码器等待初始化分片的阶段。 */
class FixtureSource {
  static source?: FixtureSource;
  static isTypeSupported = vi.fn().mockReturnValue(true);
  onsourceopen?: () => void;
  /** 允许在实际就绪后再触发 sourceopen。 */
  constructor() {
    FixtureSource.source = this;
  }
  addSourceBuffer = vi
    .fn()
    .mockReturnValue({ buffered: { length: 0 }, updating: false, appendBuffer: vi.fn() });
}

/** 提供当前单路订阅的场景参数，测试重渲染时保持回调稳定。 */
function props(): ComponentProps<typeof MonitorPlayer> {
  return {
    shopId: "one",
    channel: {
      id: "a",
      version: "p1.1.0123456789abcdef",
      online: true,
      group: "",
      heatmap: true,
      label: "门口",
    },
    metric: "dwell",
    period: "5m",
    range: "auto",
    opacity: 80,
    active: true,
    heat: true,
    onExpired: vi.fn(),
    onRefresh: vi.fn(),
  };
}

/** 模拟门店目录刷新成功，票据权限仍由下游独立验证。 */
function Preview({ refresh, children }: { refresh: () => void; children: ReactNode }): JSX.Element {
  const [activity] = useState(/** 每次挂载创建独立生命周期。 */ (): PreviewActivity => new PreviewActivity());
  useLayoutEffect(
    /** 测试与商家视频墙使用相同的浏览器事件。 */
    () => activity.attach(
      /** 目录请求本身由入口集成测试覆盖。 */
      (): void => { refresh(); activity.verified(); },
      vi.fn(),
    ),
    [activity, refresh],
  );
  return <PreviewContext value={activity}>{children}</PreviewContext>;
}

/** 两路摄像头共用一个页面控制会话，仅第一路申请热层。 */
function wall(input: ComponentProps<typeof MonitorPlayer>, two = false): JSX.Element {
  return (
    <Preview refresh={input.onRefresh}>
      <LiveControlProvider shopId={input.shopId} onExpired={input.onExpired} onRefresh={input.onRefresh}>
        <MonitorPlayer {...input} />
        {two && (
          <MonitorPlayer
            {...input}
            active={false}
            heat={false}
            channel={{ ...input.channel, id: "b", label: "室内" }}
          />
        )}
      </LiveControlProvider>
    </Preview>
  );
}

/** 让异步票据、媒体协商和 React 更新提交。 */
async function tick(ms = 0): Promise<void> {
  await act(
    /** 仅推进本用例的模拟时钟。 */ async (): Promise<void> => {
      await vi.advanceTimersByTimeAsync(ms);
    },
  );
}

/** 完成单次票据认证，随后等待 WebRTC 订阅发出。 */
async function ready(): Promise<FixtureSocket> {
  await tick();
  const control = sockets[0];
  act(
    /** 完成控制连接的认证握手。 */ (): void => {
      control.open();
      control.emit({ op: "ready", id: controlId });
    },
  );
  await tick();
  return control;
}

/** 模拟浏览器已解码第一帧，使用兼容时间回调路径。 */
function frame(): void {
  const video = screen.getByLabelText("门口 实时预览");
  Object.defineProperties(video, {
    readyState: { value: 4 },
    videoWidth: { value: 848 },
    videoHeight: { value: 480 },
  });
  fireEvent.timeUpdate(video);
}

it("布局隐藏超过停帧阈值后复用原轨道，离开时只释放一次",
  /** 模拟单画面期间隐藏的另一路，浏览器未提交可见帧也不能误判断流。 */
  async (): Promise<void> => {
    const input = { ...props(), heat: false };
    const view = render(wall(input));
    const control = await ready();
    const video = screen.getByLabelText("门口 实时预览");
    frame();
    view.rerender(wall({ ...input, active: false, parked: true }));
    await tick(12000);
    view.rerender(wall(input));
    expect(screen.getByLabelText("门口 实时预览")).toBe(video);
    expect(video.parentElement?.style.opacity).toBe("0");
    Object.defineProperty(video, "currentTime", { value: 14 });
    fireEvent.timeUpdate(video);
    expect(video.parentElement?.style.opacity).toBe("1");
    expect(sockets).toHaveLength(1);
    expect(control.sent.map(/** 只允许调整焦点。 */ (item): string => item.op))
      .toEqual(["auth", "offer", "focus", "focus"]);
    view.unmount();
    expect(control.readyState).toBe(3);
  },
);

it("网络恢复探测在收到 WebRTC 新帧后才结束兼容流",
  /** 使用真实播放器和受控传输，确认回升不会重新取票或丢弃仍可用的兼容画面。 */
  async (): Promise<void> => {
    const create = URL.createObjectURL;
    const revoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn().mockReturnValue("blob:fixture");
    URL.revokeObjectURL = vi.fn();
    const view = render(wall({ ...props(), heat: false }));
    try {
      const control = await ready();
      act(/** 模拟一次协商失败。 */ (): void => {
        control.emit({ op: "error", id: control.sent[1].id, reason: "unavailable" });
      });
      await tick();
      act(/** 准备兼容流。 */ (): void => FixtureSource.source?.onsourceopen?.());
      sockets[1].open();
      act(/** 提交媒体头。 */ (): void => sockets[1].emit({ op: "init", mime: "video/mp4;codecs=avc1" }));
      frame();
      expect(screen.getByRole("status", { name: "兼容流" })).toBeVisible();
      fireEvent(window, new Event("online"));
      await tick();
      expect(sockets[1].readyState).toBe(1);
      const candidate = view.container.querySelector<HTMLVideoElement>('video[data-protocol="rtc"]')!;
      expect(candidate).toBeTruthy();
      Object.defineProperties(candidate, {
        readyState: { value: 4 }, videoWidth: { value: 848 }, videoHeight: { value: 480 },
      });
      fireEvent.timeUpdate(candidate);
      expect(screen.getByLabelText("门口 实时预览")).toBe(candidate);
      expect(screen.getByRole("status", { name: "实时" })).toBeVisible();
      expect(screen.queryByRole("status", { name: "兼容流" })).toBeNull();
      expect(sockets[1].readyState).toBe(3);
      expect(requests).toEqual(["/api/monitor/ticket"]);
      expect(control.sent.filter(/** 确认只增加一次探测。 */ (item): boolean => item.op === "offer")).toHaveLength(2);
    } finally {
      view.unmount();
      URL.createObjectURL = create;
      URL.revokeObjectURL = revoke;
    }
  },
);

/** 完整空场和样本积累状态均属于有效的热度响应。 */
function report(id: string, end: number, status: "empty" | "insufficient" = "empty"): object {
  return {
    op: "heat",
    id,
    heat: {
      status,
      width: 34,
      height: 20,
      coverage: 1,
      start: end - (status === "empty" ? 300 : 30),
      end,
      values: [],
      blocked: [],
      exclude: [],
      reference: null,
    },
  };
}

beforeEach(
  /** 以可控的本机浏览器环境代替媒体及网络依赖。 */ (): void => {
    sockets.length = requests.length = 0;
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(/** 模拟清空播放。 */ (): void => {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(/** 不加载外部媒体。 */ (): void => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.stubGlobal("WebSocket", FixtureSocket);
    vi.stubGlobal("RTCPeerConnection", FixturePeer);
    vi.stubGlobal("RTCRtpReceiver", {
      getCapabilities: vi.fn().mockReturnValue({ codecs: [{ mimeType: "video/H264" }] }),
    });
    vi.stubGlobal("MediaSource", FixtureSource);
    vi.stubGlobal(
      "fetch",
      /** 非票据请求只允许在最后一级受控降级中使用。 */
      async (path: string): Promise<Response> => {
        requests.push(path);
        return path.includes("/ticket")
          ? Response.json({ ticket: "synthetic" })
          : new Response(null, { status: 204 });
      },
    );
  },
);

afterEach(
  /** 释放实例及测试运行时的模拟对象。 */ (): void => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    FixtureSource.source = undefined;
  },
);

it("单页双路仅兑换一次票据，切指标只替换热度，迟到快照和旧编号不再生效", /** 同时验证信令地址无凭据、焦点更新和撤权清场。 */
async (): Promise<void> => {
  const input = props();
  const view = render(wall(input, true));
  const control = await ready();
  expect(sockets).toHaveLength(1);
  expect(control.url.pathname + control.url.search).toBe("/api/monitor/live");
  expect(control.sent[0]).toEqual({ op: "auth", ticket: "synthetic" });
  expect(control.sent[1]).toMatchObject({ op: "offer", active: true, channel: "a" });
  expect(control.sent[2]).toMatchObject({ op: "offer", active: false, channel: "b" });
  frame();
  const first = control.sent[3];
  expect(first).toMatchObject({ op: "heat", period: "5m", channel: "a" });
  act(/** 收到当前时段的空场汇总。 */ (): void => control.emit(report(first.id, 300)));
  expect(screen.getByText(/无活动记录/)).toBeVisible();
  view.rerender(wall({ ...input, metric: "passages" }, true));
  expect(control.sent[4]).toEqual({ op: "close", id: first.id });
  const second = control.sent[5];
  expect(second).toMatchObject({ op: "heat", metric: "passages" });
  expect(second.id).not.toBe(first.id);
  act(
    /** 先推当前结果，再模拟旧快照和旧指标订阅迟到。 */ (): void => {
      control.emit(report(second.id, 305, "insufficient"));
      control.emit(report(second.id, 300));
      control.emit(report(first.id, 310));
    },
  );
  expect(screen.getByText(/正在积累样本/)).toBeVisible();
  view.rerender(wall({ ...input, active: false, heat: false }, true));
  expect(control.sent).toContainEqual({ op: "focus", id: control.sent[1].id, active: false });
  expect(screen.queryByText(/正在积累样本/)).toBeNull();
  act(
    /** 明确撤权时不按网络失败处理。 */ (): void =>
      control.emit({ op: "error", id: control.sent[1].id, reason: "denied" }),
  );
  expect(input.onRefresh).toHaveBeenCalledOnce();
  expect(screen.queryByLabelText(/实时预览/)).toBeNull();
  expect(requests).toEqual(["/api/monitor/ticket"]);
});

it("WebRTC 画面停止更新 1 秒后清除旧帧，兼容流单独鉴权，权限变化禁止继续降级", /** 只有单路解码异常允许尝试兼容层，显式拒绝须重新确认会话。 */
async (): Promise<void> => {
  const input = props();
  const oldCreate = URL.createObjectURL,
    oldRevoke = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn().mockReturnValue("blob:fixture");
  URL.revokeObjectURL = vi.fn();
  const view = render(wall(input));
  try {
    const control = await ready();
    frame();
    const first = screen.getByLabelText("门口 实时预览");
    await tick(1001);
    expect(first).not.toBeInTheDocument();
    expect(control.sent).toContainEqual({ op: "close", id: control.sent[1].id });
    act(/** 开始接收独立媒体连接。 */ (): void => FixtureSource.source?.onsourceopen?.());
    const media = sockets[1];
    media.open();
    expect(media.url.pathname + media.url.search).toBe("/api/monitor/media");
    expect(media.sent[0]).toMatchObject({ op: "media", channel: "a", active: true, control: controlId });
    expect(media.sent[0].id).not.toBe(control.sent[1].id);
    act(/** 机位维护时清除媒体，不能转向低帧率接口。 */ (): void => media.close(4423));
    expect(input.onRefresh).toHaveBeenCalledOnce();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:fixture");
    expect(screen.queryByLabelText(/实时预览/)).toBeNull();
    expect(requests).toEqual(["/api/monitor/ticket"]);
  } finally {
    view.unmount();
    URL.createObjectURL = oldCreate;
    URL.revokeObjectURL = oldRevoke;
  }
});

it("离线窗口不轮询画面，恢复后重新协商原帧率预览", /** 只重建恢复的机位，沿用本页控制会话。 */
async (): Promise<void> => {
  const input = props();
  const view = render(wall(input));
  const control = await ready();
  const first = control.sent[1];
  view.rerender(wall({ ...input, channel: { ...input.channel, online: false } }));
  await tick(5000);
  expect(screen.getByText("设备离线，正在重连…")).toBeVisible();
  expect(control.sent).toContainEqual({ op: "close", id: first.id });
  expect(requests).toEqual(["/api/monitor/ticket"]);
  view.rerender(wall(input));
  await tick();
  expect(control.sent.at(-1)).toMatchObject({ op: "offer", channel: "a" });
  expect(control.sent.at(-1)?.id).not.toBe(first.id);
});

/** 目录复核后，模拟配对在取票前已失效。 */
function denyTicket(): void {
  vi.stubGlobal("fetch", /** 统计复核后的唯一请求。 */ async (path: string): Promise<Response> => {
    requests.push(path);
    return new Response(null, { status: 401 });
  });
}

it("播放租约失效时先复核目录，取票确认配对已过期后不再重试", /** 明确的过期通知不走网络重试。 */
async (): Promise<void> => {
  const input = props();
  render(wall(input));
  const control = await ready();
  denyTicket();
  act(/** 服务端撤销整个页面的观看授权。 */ (): void => control.close(4401));
  await tick(20000);
  expect(input.onExpired).toHaveBeenCalledOnce();
  expect(screen.queryByLabelText(/实时预览/)).toBeNull();
  expect(input.onRefresh).toHaveBeenCalledOnce();
  expect(requests).toEqual(["/api/monitor/ticket", "/api/monitor/ticket"]);
});

it("兼容能力不足才降级到低帧率预览，控制仍持有订阅授权", /** 兼容预览继续使用同源媒体连接。服务端撤权立即停止订阅。 */
async (): Promise<void> => {
  const input = props();
  vi.stubGlobal("MediaSource", undefined);
  render(wall(input));
  const control = await ready();
  act(
    /** 服务确认该窗口的 WebRTC 不可用。 */ (): void =>
      control.emit({ op: "error", id: control.sent[1].id, reason: "unavailable" }),
  );
  await tick();
  expect(screen.getByText("正在连接低帧率预览…")).toBeVisible();
  const jpeg = sockets[1];
  act(/** 连接后只发一次窗口登记。 */ (): void => jpeg.open());
  expect(jpeg.sent).toEqual([expect.objectContaining({
    op: "jpeg", channel: "a", control: controlId, active: true, analysis: false,
  })]);
  expect(requests).toHaveLength(1);
  denyTicket();
  act(/** 低帧率预览也受控制会话约束。 */ (): void => control.close(4401));
  expect(jpeg.readyState).toBe(3);
  await tick();
  const end = requests.length;
  await tick(4000);
  expect(input.onExpired).toHaveBeenCalledOnce();
  expect(requests).toHaveLength(end);
  expect(screen.queryByLabelText(/实时预览/)).toBeNull();
});

it("编码额度已满后只停受限窗口，重新申请时不打断另一画面", /** 两路共用一个控制连接，拒绝的一路不改用分片或逐帧轮询。 */
async (): Promise<void> => {
  render(wall(props(), true));
  const control = await ready();
  const other = screen.getByLabelText("室内 实时预览");
  const id = control.sent[1].id;
  act(/** 拒绝门口的 WebRTC 订阅。 */ (): void => control.emit({ op: "error", id, reason: "overload" }));
  expect(screen.queryByLabelText("门口 实时预览")).toBeNull();
  expect(screen.getByLabelText("室内 实时预览")).toBe(other);
  expect(control.sent.at(-1)).toEqual({ op: "close", id });
  expect(FixtureSource.source).toBeUndefined();
  expect(requests).toEqual(["/api/monitor/ticket"]);
  fireEvent.click(screen.getByRole("button", { name: "网关繁忙，重试 门口" }));
  await tick();
  expect(control.sent.at(-1)).toMatchObject({ op: "offer", channel: "a" });
  expect(control.sent.at(-1)?.id).not.toBe(id);
  expect(screen.getByLabelText("室内 实时预览")).toBe(other);
  expect(requests).toEqual(["/api/monitor/ticket"]);
});

it("热度额度已满只清除热层，更换指标后仍可继续", /** 热度拒绝不能让独立实况解码降级。 */
async (): Promise<void> => {
  const input = props();
  const view = render(wall(input));
  const control = await ready();
  frame();
  const player = screen.getByLabelText("门口 实时预览");
  const id = control.sent[2].id;
  act(/** 先收到实时热度，随后热度订阅不可用。 */ (): void => {
    control.emit(report(id, 300));
    control.emit({ op: "error", id, reason: "overload" });
  });
  expect(screen.getByText(/热度繁忙/)).toBeVisible();
  expect(screen.queryByText(/无活动记录/)).toBeNull();
  view.rerender(wall({ ...input, metric: "passages" }));
  expect(control.sent.at(-1)).toMatchObject({ op: "heat", metric: "passages", channel: "a" });
  expect(screen.getByLabelText("门口 实时预览")).toBe(player);
  expect(requests).toEqual(["/api/monitor/ticket"]);
});

it("兼容流明确报告过载后等待重试，不走低帧率预览", /** 不支持 WebRTC 时也尊重网关实际额度。 */
async (): Promise<void> => {
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn().mockReturnValue("blob:fixture");
  URL.revokeObjectURL = vi.fn();
  vi.stubGlobal("RTCPeerConnection", undefined);
  const view = render(wall(props()));
  try {
    await ready();
    act(/** 媒体就绪后尝试订阅。 */ (): void => FixtureSource.source?.onsourceopen?.());
    sockets[1].open();
    act(/** 第五路编码被拒绝。 */ (): void => sockets[1].close(4429));
    await tick(10000);
    expect(screen.getByRole("button", { name: "网关繁忙，重试 门口" })).toBeVisible();
    expect(screen.queryByLabelText(/实时预览/)).toBeNull();
    expect(requests).toEqual(["/api/monitor/ticket"]);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:fixture");
  } finally {
    view.unmount();
    URL.createObjectURL = create;
    URL.revokeObjectURL = revoke;
  }
});

it("整页控制连接达到上限时等待手动重试，只重新申请一张票据", /** 页面切回前台也不会绕过会话限制。 */
async (): Promise<void> => {
  render(wall(props(), true));
  await tick();
  act(/** 模拟超出连接上限的控制握手。 */ (): void => sockets[0].close(4429));
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  await tick(20000);
  expect(requests).toEqual(["/api/monitor/ticket"]);
  expect(screen.getAllByRole("button", { name: /网关繁忙/ })).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "网关繁忙，重试 室内" }));
  await tick();
  expect(requests).toEqual(["/api/monitor/ticket", "/api/monitor/ticket"]);
  expect(sockets).toHaveLength(2);
});

it("短时后台保留控制与视频，暂停热度，回来等新帧再显示", /** 尚未满宽限时不重取票、不降级。 */
async (): Promise<void> => {
  const input = props();
  render(wall(input));
  const control = await ready();
  frame();
  const video = screen.getByLabelText<HTMLVideoElement>("门口 实时预览");
  const heat = control.sent[2];
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  await tick(12000);
  expect(video.parentElement).toHaveStyle({ opacity: "0" });
  expect(control.sent.at(-1)).toEqual({ op: "close", id: heat.id });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  fireEvent.timeUpdate(video);
  expect(video.parentElement).toHaveStyle({ opacity: "0" });
  video.currentTime = 1;
  fireEvent.timeUpdate(video);
  expect(screen.getByLabelText("门口 实时预览")).toBe(video);
  expect(video.parentElement).toHaveStyle({ opacity: "1" });
  expect(control.sent.at(-1)).toMatchObject({ op: "heat", channel: "a" });
  expect(requests).toEqual(["/api/monitor/ticket"]);
  expect(input.onRefresh).not.toHaveBeenCalled();
});

it("进入后台超过宽限后取消订阅，恢复后新票据重新连接，旧控制连接的迟到消息无效", /** 页面恢复不能沿用任何旧票据、媒体或统计图层。 */
async (): Promise<void> => {
  const input = props();
  render(wall(input));
  const control = await ready();
  frame();
  const heat = control.sent[2];
  act(/** 首次订阅已有可见统计。 */ (): void => control.emit(report(heat.id, 300)));
  expect(screen.getByText(/无活动记录/)).toBeVisible();
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  await tick(15000);
  expect(control.readyState).toBe(3);
  expect(screen.queryByLabelText(/实时预览/)).toBeNull();
  expect(screen.queryByText(/无活动记录/)).toBeNull();
  expect(requests).toHaveLength(1);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  await tick();
  expect(requests).toEqual(["/api/monitor/ticket", "/api/monitor/ticket"]);
  expect(sockets).toHaveLength(2);
  act(
    /** 旧连接撤权消息与数据均不应影响新代次。 */ (): void => {
      control.emit({ op: "error", id: heat.id, reason: "changed" });
      control.emit(report(heat.id, 305));
    },
  );
  expect(input.onRefresh).toHaveBeenCalledOnce();
  expect(screen.queryByText(/无活动记录/)).toBeNull();
});

/** 主播放器以首帧事件就绪，行人层随后从同一视频元素读取精确的 RTP 时钟。 */
function enableTracking(label: string, rtpTimestamp: number): void {
  const video = screen.getByLabelText(label + " 实时预览");
  let draw: VideoFrameRequestCallback | undefined;
  Object.defineProperties(video, {
    paused: { value: false },
    readyState: { value: 4 },
    videoWidth: { value: 848 },
    videoHeight: { value: 480 },
    requestVideoFrameCallback: {
      value: /** 保存单路跟踪呈现回调。 */ (next: VideoFrameRequestCallback): number => {
        draw = next;
        return 1;
      },
    },
    cancelVideoFrameCallback: { value: vi.fn() },
  });
  fireEvent.timeUpdate(video);
  act(/** 提交该路视频的首个可对时位置。 */ (): void => draw?.(performance.now(), {
    mediaTime: 1, rtpTimestamp, presentedFrames: 1, presentationTime: 0, expectedDisplayTime: 0, width: 848, height: 480,
  }));
}

it("同一票据在两个独立媒体时钟上常驻跟踪，切焦点不重订，单路失权后丢弃迟到结果",
  /** 覆盖控制通道分发、数据契约和行人层生命周期。 */
  async (): Promise<void> => {
    const input = { ...props(), heat: false, tracking: true };
    const view = render(wall(input, true));
    const control = await ready();
    enableTracking("门口", 2000);
    enableTracking("室内", 10000);
    const [a, b] = control.sent.slice(3);
    expect(a).toMatchObject({ op: "tracks", stream: control.sent[1].id, channel: "a" });
    expect(b).toMatchObject({ op: "tracks", stream: control.sent[2].id, channel: "b" });
    expect(a.id).not.toBe(b.id);
    /** 观察不同机位之间编号不被串用。 */
    function push(id: string, stamp: number, number: number): void {
      control.emit({ op: "tracks", id, tracks: {
        mode: "rtc", stamp, ageMs: 40, windowMs: 250, boxes: [[.1, .1, .7, .8, number]],
        analysisVersion: 2, tracking: { segment: id + ":1", source: { num: String(stamp), den: 90000 },
          observations: [{ id: number, evidence: "strong" }] },
      } });
    }
    act(/** 两路可以同时显示各自的编号。 */ (): void => {
      push(a.id, 2000, 12);
      push(b.id, 10000, 31);
    });
    expect(screen.getByText("#012")).toBeVisible();
    expect(screen.getByText("#031")).toBeVisible();
    view.rerender(wall({ ...input, active: false }, true));
    expect(control.sent.filter(/** 焦点调整不重复注册。 */ (packet): boolean => packet.op === "tracks")).toHaveLength(2);
    act(/** 单路失步只清理对应的结果，另一窗口持续播放。 */ (): void => {
      control.emit({ op: "tracks", id: a.id, tracks: null });
    });
    expect(screen.queryByText("#012")).toBeNull();
    expect(screen.getByText("#031")).toBeVisible();
    view.rerender(wall({ ...input, tracking: false }, true));
    expect(control.sent).toContainEqual({ op: "close", id: a.id });
    expect(control.sent).toContainEqual({ op: "close", id: b.id });
    act(/** 分析权限撤销后相同控制连接的迟到推送被丢弃。 */ (): void => push(b.id, 10000, 31));
    expect(screen.queryByText("#031")).toBeNull();
    expect(screen.getByLabelText("室内 实时预览")).toBeVisible();
    expect(sockets).toHaveLength(1);
    expect(requests).toEqual(["/api/monitor/ticket"]);
  });
