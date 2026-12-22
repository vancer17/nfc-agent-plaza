/**
 * 商家监控的单向视频接收。每个实例只持有一个通道的解码器，不能访问摄像头地址。
 * 只有浏览器实际呈现新视频帧才续期，控制连接撤销时立即清除正在播放的媒体。
 */
import { z } from "zod";
import { isAccessError, OVERLOAD_CODE, type LiveControl, type LiveTarget } from "./live-control";

/** 已经选择的传输层，低帧预览沿用独立的遮挡图像接口。 */
export type VideoTransport = "rtc" | "mse";

/** 单次视频订阅。浏览器只持有逻辑通道、机位版本和当前授权连接。 */
interface VideoRequest {
  video: HTMLVideoElement;
  control: LiveControl;
  channel: string;
  version: string;
  mode: VideoTransport;
  active: () => boolean;
  /** 比例为零时遮住旧帧并卸载热层；收到新呈现后再传实际比例。 */
  present: (ratio: number) => void;
  fallback: () => void;
  overloaded: () => void;
}

/** 分段守卫只记录协议阶段和耗时，不保存地址、凭据或会话内容。 */
type Startup = "gather" | "handshake" | "decode";

/** 网络传输与浏览器播放器共用的取消及降级边界。 */
interface MediaRequest extends VideoRequest {
  target: LiveTarget;
  stage: (step: Startup) => void;
  signal: AbortSignal;
  fail: () => void;
  whenVisible: (start: () => void) => void;
  play: () => void;
  subscribed: (received?: () => Promise<number>, catchUp?: () => number) => void;
}

/** 开始仅接收视频的本地协商。等待浏览器收齐候选，在控制连接中一次性发送完整描述。 */
async function rtc({
  video,
  control,
  signal,
  target,
  stage,
  active,
  whenVisible,
  play,
  fail,
  overloaded,
  subscribed,
}: MediaRequest): Promise<void> {
  const pc = new RTCPeerConnection({ iceServers: [] });
  signal.addEventListener(
    "abort",
    /** 局域网媒体不会在失去控制后继续播放。 */
    (): void => pc.close(),
    { once: true },
  );
  const receiver = pc.addTransceiver("video", { direction: "recvonly" });
  const codecs = RTCRtpReceiver.getCapabilities?.("video")?.codecs.filter(
    /** 网关目前只提供 H.264 视频。 */
    (codec): boolean => codec.mimeType.toLowerCase() === "video/h264",
  );
  if (codecs?.length === 0) {
    fail();
    return;
  }
  if (codecs?.length) receiver.setCodecPreferences?.(codecs);
  pc.onconnectionstatechange =
    /** 连接显式失败时不等待首帧守卫。 */
    (): void => {
      if (pc.connectionState === "failed") fail();
      else if (pc.connectionState === "connected") stage("decode");
    };
  pc.ontrack =
    /** 仅接入本次授权的视频轨道，不接收其他轨道或自动播放音频。 */
    ({ track }): void => {
      if (signal.aborted || track.kind !== "video") return;
      track.onended = fail;
      video.srcObject = new MediaStream([track]);
      play();
    };
  const offer = await pc.createOffer();
  if (signal.aborted) return;
  await pc.setLocalDescription(offer);
  if (signal.aborted) return;
  if (pc.iceGatheringState !== "complete") {
    await new Promise<void>(
      /** 首帧超时、离开页面及 ICE 收集完毕都会结束等待。 */
      (resolve): void => {
        signal.addEventListener("abort", /** 终止本次协商。 */ (): void => resolve(), { once: true });
        pc.onicegatheringstatechange =
          /** 本机候选收齐后再发起服务端订阅。 */
          (): void => {
            if (pc.iceGatheringState === "complete") resolve();
          };
      },
    );
  }
  if (signal.aborted) return;
  const sdp = pc.localDescription?.sdp;
  if (!sdp) {
    fail();
    return;
  }
  /** 仅在可见帧停滞时读取本机接收字节，不保存地址、候选或完整统计报告。 */
  async function received(): Promise<number> {
    const stats = await pc.getStats();
    let bytes = 0;
    stats.forEach(
      /** 该连接只有一条视频轨道，按入站 RTP 计数，忽略控制报文。 */
      (row: unknown): void => {
        if (row && typeof row === "object" && "type" in row && row.type === "inbound-rtp" &&
          "bytesReceived" in row && typeof row.bytesReceived === "number") bytes += row.bytesReceived;
      },
    );
    return bytes;
  }
  whenVisible(
    /** ICE 在隐藏期间收齐的情况，等当前页面恢复后再实际占用网关编码。 */
    (): void => {
      stage("handshake");
      const unsubscribe = control.subscribe(
        { ...target, op: "offer", sdp, active: active() },
        /** 协商失败允许尝试兼容播放，明确的权限错误已经在控制层截断。 */
        (event): void => {
          if (signal.aborted) return;
          if (event.op === "error" && event.reason === "overload") {
            overloaded();
            return;
          }
          if (event.op !== "answer") {
            fail();
            return;
          }
          void pc.setRemoteDescription({ type: "answer", sdp: event.sdp }).catch(fail);
        },
      );
      signal.addEventListener("abort", unsubscribe, { once: true });
      subscribed(typeof pc.getStats === "function" ? received : undefined);
    },
  );
}

const initMessage = z.object({
  op: z.literal("init"),
  mime: z
    .string()
    .max(128)
    .regex(/^video\/mp4\s*;/i),
});

/** 独立的分片连接。保留完整的解码顺序，处理不过来时退出整条订阅，绝不随机丢弃参考帧。 */
function mse({ video, control, target, signal, fail, overloaded, active, subscribed, play, whenVisible }: MediaRequest): void {
  if (typeof MediaSource === "undefined") {
    fail();
    return;
  }
  const source = new MediaSource();
  const url = URL.createObjectURL(source);
  let media: WebSocket | undefined;
  let buffer: SourceBuffer | undefined;
  const chunks: ArrayBuffer[] = [];
  let bytes = 0;
  let receivedBytes = 0;
  let lastTrim = 0;
  signal.addEventListener(
    "abort",
    /** 关闭媒体套接字并丢弃所有排队分片。 */
    (): void => {
      media?.close();
      chunks.length = 0;
      if (source.readyState === "open" && buffer?.updating) {
        try {
          buffer.abort();
        } catch {
          /* 已由浏览器释放。 */
        }
      }
      URL.revokeObjectURL(url);
    },
    { once: true },
  );
  /** 返回前台时立即追到末段，不播放离开期间积累的历史画面。 */
  function catchUp(): number {
    const ranges = buffer?.buffered;
    if (!ranges?.length) return -1;
    const last = ranges.length - 1;
    const start = ranges.start(last);
    const end = ranges.end(last);
    if (video.currentTime < start || end - video.currentTime > 0.65)
      video.currentTime = Math.max(start, end - 0.15);
    return Math.max(start, end - 0.65);
  }
  /** 同一 SourceBuffer 只进行一次追加或清理，尽量贴近直播边缘并限制历史缓冲。 */
  function drain(): void {
    if (signal.aborted || !buffer || buffer.updating) return;
    try {
      catchUp();
      const ranges = buffer.buffered;
      if (ranges.length) {
        if (video.currentTime - Math.max(lastTrim, ranges.start(0)) > 6) {
          lastTrim = video.currentTime - 3;
          buffer.remove(0, lastTrim);
          return;
        }
      }
      const chunk = chunks.shift();
      if (chunk) {
        bytes -= chunk.byteLength;
        buffer.appendBuffer(chunk);
      }
    } catch {
      fail();
    }
  }
  /** 浏览器可附加分片后才申请流，避免连接等待期间积压。 */
  function open(): void {
    if (signal.aborted || media) return;
    try {
      const initialFocus = active();
      media = control.media(target, initialFocus);
      media.onclose =
        /** 媒体连接上的权限异常和主控制连接执行相同的清屏逻辑。 */
        ({ code }): void => {
          if (signal.aborted) return;
          if (isAccessError(code)) control.reject(code);
          else if (code === OVERLOAD_CODE) overloaded();
          else fail();
        };
      media.onmessage =
        /** 首条消息声明编解码配置，后续帧均为有界二进制分片。 */
        ({ data }: MessageEvent<unknown>): void => {
          if (signal.aborted) return;
          try {
            if (typeof data === "string") {
              if (data.length > 512) {
                control.reject(1008);
                return;
              }
              const header: unknown = JSON.parse(data);
              if (
                typeof header === "object" &&
                header &&
                "reason" in header &&
                (header.reason === "denied" || header.reason === "changed")
              ) {
                control.reject(header.reason === "denied" ? 4403 : 4409);
                return;
              }
              if (buffer) throw new Error();
              const { mime } = initMessage.parse(header);
              if (!MediaSource.isTypeSupported(mime)) {
                fail();
                return;
              }
              buffer = source.addSourceBuffer(mime);
              buffer.onupdateend = drain;
              buffer.onerror = fail;
              subscribed(/** 返回累计有效分片字节，独立于待解码队列大小。 */ async (): Promise<number> => receivedBytes, catchUp);
              if (initialFocus !== active()) control.focus(target.id, active());
              play();
              return;
            }
            if (
              !buffer ||
              !(data instanceof ArrayBuffer) ||
              !data.byteLength ||
              chunks.length >= 32 ||
              bytes + data.byteLength > 4 * 1024 * 1024
            ) {
              fail();
              return;
            }
            bytes += data.byteLength;
            receivedBytes += data.byteLength;
            chunks.push(data);
            drain();
          } catch {
            fail();
          }
        };
    } catch {
      fail();
    }
  }
  source.onsourceopen = /** 页面隐藏时推迟媒体握手，已订阅的分片继续受队列上限约束。 */ (): void => whenVisible(open);
  video.src = url;
}

/** 共享控制层负责后台宽限与授权期限。单个通道只跟随可见性暂停呈现守卫。 */
interface VideoHandle {
  close: () => void;
  focus: (active: boolean) => void;
  visibility: (visible: boolean) => void;
}

/** 接入一个媒体订阅并返回可独立更新焦点、恢复播放及回收资源的句柄。 */
export function startVideo(request: VideoRequest): VideoHandle {
  const { video, mode, control, channel, version, present, fallback } = request;
  const target: LiveTarget = { id: crypto.randomUUID(), channel, version };
  const task = new AbortController();
  const { signal } = task;
  let registered = false;
  let visible = false;
  let pending: (() => void) | undefined = connect;
  let incoming: (() => Promise<number>) | undefined;
  let catchUp: (() => number) | undefined;
  let timer: number | undefined;
  let sample: number | undefined;
  let generation = 0;
  let visit = 0;
  let callback: number | undefined;
  let aspect = 0;
  let lastTime = -1;
  let step: Startup = "gather";
  let started = performance.now();
  let sampleStart = started;
  let frames = 0;
  video.dataset.protocol = mode;
  video.dataset.streamId = target.id;
  delete video.dataset.firstFrameMs;
  delete video.dataset.firstFrameReceivedMs;
  delete video.dataset.fps;
  /** 前台首次协商累计不超过八秒。媒体首帧出现后沿用停帧恢复机制。 */
  function stage(next: Startup): void {
    if (signal.aborted || lastTime >= 0) return;
    step = next;
    if (!visible) return;
    window.clearTimeout(timer);
    const remaining = Math.max(0, 8000 - (performance.now() - started));
    const limit = next === "gather" ? 2000 : next === "handshake" ? 5000 : 3000;
    timer = window.setTimeout(expire, Math.min(remaining, limit));
  }
  let earliest = -1;
  /** 每次收到新帧或更改生命周期时作废旧超时和仍在途的收包判断。 */
  function disarm(): void {
    generation++;
    window.clearTimeout(timer);
    window.clearTimeout(sample);
  }
  /** 保留媒体与解码器，但上层必须立即遮挡过期画面及其统计层。 */
  function mask(): void {
    if (aspect) present(0);
    aspect = 0;
  }
  /** 卸载、撤权、离开页面或播放超时均释放当前所有解码状态。 */
  function close(): void {
    if (signal.aborted) return;
    task.abort();
    control.signal.removeEventListener("abort", close);
    disarm();
    pending = undefined;
    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
    video.ontimeupdate = null;
    video.onerror = null;
    video.hidden = true;
    video.pause();
    video.srcObject = null;
    video.removeAttribute("src");
    video.load();
  }
  /** 只允许未撤权的当前订阅报告结果，先撤销媒体与计时器再切换界面。 */
  function finish(next: () => void): void {
    if (signal.aborted || control.signal.aborted) return;
    close();
    next();
  }
  /** 媒体能力或连接故障允许正常降级。 */
  function fail(): void {
    if (!signal.aborted && !control.signal.aborted && mode === "rtc") {
      console.info("[监控] WebRTC 未能继续播放", lastTime < 0 ? step : "playback", Math.round(performance.now() - started));
    }
    finish(fallback);
  }
  /** 网关额度不足时清屏等待用户主动重试。 */
  function overloaded(): void {
    finish(request.overloaded);
  }
  /** 焦点仅在成功注册后发送，注册首包带上协商期间的最新选择。 */
  function focus(active: boolean): void {
    if (!signal.aborted && registered) control.focus(target.id, active);
  }
  /** 当前订阅可接收焦点变化，并按需提供传输累计字节及兼容流追帧操作。 */
  function subscribed(read?: () => Promise<number>, seek?: () => number): void {
    registered = true;
    incoming = read;
    catchUp = seek;
  }
  /** 仅在前台建立媒体连接，页面隐藏期间只保留已有连接。 */
  function whenVisible(start: () => void): void {
    if (signal.aborted) return;
    if (visible && !document.hidden) start();
    else pending = start;
  }
  /** 忽略后台计时器和上一轮播放产生的失败，明确的网络与解码错误仍由传输层处理。 */
  function expire(): void {
    if (visible && !document.hidden) fail();
  }
  /** 首次接轨或恢复时重新请求本机播放，兼容流同步跳到直播尾部。 */
  function play(): void {
    if (signal.aborted || !visible || document.hidden) return;
    const attempt = generation;
    try {
      if (catchUp) earliest = catchUp();
      if (mode === "rtc" && !video.srcObject) return;
      void video.play().catch(
        /** 新帧、离页或重新进入前台均可能使原 play 请求失效。 */
        (): void => { if (attempt === generation) expire(); },
      );
    } catch {
      fail();
    }
  }
  /** 连续一秒未呈现时先遮旧帧，仅在此时采样输入。持续收包允许额外两秒本机恢复。 */
  function stalled(): void {
    if (signal.aborted || !visible || document.hidden) return;
    mask();
    const read = incoming;
    if (!read) {
      fail();
      return;
    }
    play();
    if (signal.aborted) return;
    const probe = generation;
    timer = window.setTimeout(expire, 2000);
    const before = read().catch(/** 浏览器无法提供统计时沿用有限恢复期。 */ (): undefined => undefined);
    sample = window.setTimeout(
      /** 两次采样期间无入站数据才提前结束恢复。异步统计不可影响后续正常播放。 */
      async (): Promise<void> => {
        if (probe !== generation || document.hidden) return;
        try {
          const [first, last] = await Promise.all([before, read()]);
          if (probe === generation && first !== undefined && last <= first) expire();
        } catch {
          /* 读统计失败不代表断流，交给上面的恢复超时。 */
        }
      },
      500,
    );
  }
  /** 以新呈现的视频帧续期，防止相同时间戳的停滞画面一直显示。 */
  function frame(mediaTime: number, receivedAt?: number): void {
    if (
      signal.aborted ||
      !visible ||
      document.hidden ||
      !Number.isFinite(mediaTime) ||
      mediaTime <= lastTime ||
      mediaTime < earliest ||
      !video.videoWidth ||
      !video.videoHeight
    )
      return;
    const now = performance.now();
    if (lastTime < 0) {
      video.dataset.firstFrameMs = String(Math.round(now - started));
      // 浏览器只提供完整首帧最后一包的接收时刻，不能当作首个 RTP 包时间。
      if (receivedAt !== undefined && receivedAt >= started)
        video.dataset.firstFrameReceivedMs = String(Math.round(receivedAt - started));
    }
    frames++;
    if (now - sampleStart >= 2000) {
      video.dataset.fps = (frames * 1000 / (now - sampleStart)).toFixed(1);
      frames = 0;
      sampleStart = now;
    }
    lastTime = mediaTime;
    disarm();
    const ratio = video.videoWidth / video.videoHeight;
    if (aspect !== ratio) {
      aspect = ratio;
      present(ratio);
    }
    timer = window.setTimeout(stalled, 1000);
  }
  /** 每个句柄最多启动一次协议协商，隐藏中途完成的网络准备延迟至前台再提交。 */
  function connect(): void {
    const context: MediaRequest = { ...request, target, signal, stage, fail, overloaded, subscribed, play, whenVisible };
    if (mode === "rtc") void rtc(context).catch(fail);
    else {
      try {
        mse(context);
      } catch {
        fail();
      }
    }
  }
  /** 隐藏期间停用首帧和停帧判定。恢复时只用恢复后新提交、时间戳推进的帧解开遮挡。 */
  function visibility(show: boolean): void {
    if (signal.aborted || visible === show) return;
    visible = show;
    const current = ++visit;
    disarm();
    if (!show) {
      if (callback !== undefined) video.cancelVideoFrameCallback(callback);
      callback = undefined;
      video.ontimeupdate = null;
      mask();
      return;
    }
    const since = performance.now();
    frames = 0;
    sampleStart = since;
    delete video.dataset.fps;
    /** 只接收本轮已交给浏览器合成器的新帧，避免后台排队的回调串入前台。 */
    function presented(_now: number, info: VideoFrameCallbackMetadata): void {
      if (signal.aborted || current !== visit) return;
      if (info.presentationTime >= since) frame(info.mediaTime, info.receiveTime);
      if (!signal.aborted && current === visit)
        callback = video.requestVideoFrameCallback(presented);
    }
    if (typeof video.requestVideoFrameCallback === "function")
      callback = video.requestVideoFrameCallback(presented);
    else
      video.ontimeupdate =
        /** 旧版浏览器只在媒体时间实际前进时续期。 */
        (): void => {
          if (current === visit && video.readyState >= 2) frame(video.currentTime);
        };
    if (lastTime >= 0) timer = window.setTimeout(stalled, 1500);
    else {
      started = performance.now();
      if (mode === "rtc") stage(step);
      else timer = window.setTimeout(expire, 4500);
    }
    const start = pending;
    pending = undefined;
    if (start) start();
    else if (registered) play();
  }
  control.signal.addEventListener("abort", close, { once: true });
  if (control.signal.aborted) close();
  else {
    video.hidden = false;
    video.muted = true;
    video.onerror = fail;
    visibility(!document.hidden);
  }
  return { close, focus, visibility };
}
