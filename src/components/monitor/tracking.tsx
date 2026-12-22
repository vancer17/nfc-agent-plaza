/**
 * 单镜行人框。监控桥按当前播放时钟推送短期编号和位置，只在匹配的可见画幅上展示。
 * 不从排序、位置或上一页的显示号推断身份，抽帧和原视频共用绘制逻辑。
 */
"use client";

import { useEffect, useRef, useState, type JSX } from "react";
import type { z } from "zod";
import type { trackingResponse, MonitorChannel } from "@/domain/monitor";
import type { LiveControl } from "./live-control";
import styles from "./monitor-player.module.css";

/** 单次呈现的媒体时间戳、显示时限及同一画面上的短期编号。 */
type Packet = z.infer<typeof trackingResponse>;
/** 叠加与媒体订阅共用一条控制连接，每个窗口独立对时。 */
interface Options {
  video: HTMLVideoElement;
  control: LiveControl;
  channel: MonitorChannel;
}

/** 在目标上沿附近放置编号。按显示号决定避让顺序，检测器改变输出顺序不会交换标签。 */
function labels(boxes: Packet["boxes"], width: number, height: number, tracking?: Packet["tracking"]): JSX.Element[] {
  const used: { x: number; y: number; end: number }[] = [];
  const sorted = [...boxes].sort(/** 同一帧内编号互异。 */ (a, b): number => a[4] - b[4]);
  return sorted.map(/** 优先左上方，靠边时内收，两人相交时依次尝试框内和右上方。 */
    ([left, top, right, , id]): JSX.Element => {
      const label = "#" + String(id).padStart(3, "0");
      const size = label.length * 7 + 10;
      const x = left * width, y = top * height;
      const slots = [[x, y - 19], [x, y + 2], [right * width - size, y - 19], [right * width - size, y + 2], [x, y + 21]];
      let chosen;
      for (const [sx, sy] of slots) {
        if (sy < 0) continue;
        const u = Math.max(0, Math.min(sx, width - size)), v = Math.max(0, Math.min(sy, height - 18));
        const place = { x: u, y: v, end: u + size };
        chosen ??= place;
        if (!used.some(/** 预留两像素，避免相邻编号连成一块。 */
          (p): boolean => p.end + 2 > u && p.x < place.end + 2 && Math.abs(p.y - v) < 19)) {
          chosen = place;
          break;
        }
      }
      const position = chosen ?? { x: 0, y: 0, end: size };
      used.push(position);
      const weak = tracking?.observations.some((item): boolean => item.id === id && item.evidence === "weak");
      return <span key={`${tracking?.segment ?? ""}:${id}`}
        data-evidence={weak ? "weak" : "strong"}
        className={`${styles.trackId}${weak ? ` ${styles.weakTrack}` : ""}`} title={weak ? "弱观测" : "强观测"} style={{
        left: position.x * 100 / width + "%", top: position.y * 100 / height + "%",
      }}>{label}</span>;
    });
}

/** 按当前画幅绘制已验证的实测框、短期编号与强弱证据，不由框数量推导业务统计。 */
export function TrackingBoxes({ boxes, tracking }: Pick<Packet, "boxes" | "tracking">): JSX.Element {
  const layer = useRef<HTMLDivElement>(null);
  const [{ width, height }, resize] = useState({ width: 640, height: 360 });
  useEffect(/** 只在视频画幅变动时重算标签避让空间。 */ () => {
    if (!layer.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(/** 隐藏后宽高为零，恢复显示时等待新尺寸。 */ ([entry]): void => {
      const { width, height } = entry.contentRect;
      if (width && height) resize({ width, height });
    });
    observer.observe(layer.current);
    return /** 画面切换时释放原尺寸观察。 */ (): void => observer.disconnect();
  }, []);
  return <div ref={layer} className={styles.tracking} data-testid="tracking-synced"
    data-tracking-segment={tracking?.segment} aria-hidden="true">
    {boxes.length > 0 && <>
      <svg data-testid="tracking-boxes" viewBox="0 0 1000 1000" preserveAspectRatio="none">
        {boxes.map(/** 弱实测使用虚线；没有观测时不会补画历史框或预测框。 */ ([x, y, right, bottom, id]): JSX.Element => {
          const weak = tracking?.observations.some((item): boolean => item.id === id && item.evidence === "weak");
          return <rect key={`${tracking?.segment ?? ""}:${id}`} data-evidence={weak ? "weak" : "strong"}
            className={weak ? styles.weakTrack : undefined}
            x={x * 1000} y={y * 1000} width={(right - x) * 1000} height={(bottom - y) * 1000}
            stroke="currentColor" strokeDasharray={weak ? "5 4" : undefined}
            strokeWidth={1.5} vectorEffect="non-scaling-stroke" fill="none" />;
        })}
      </svg>
      {labels(boxes, width, height, tracking)}
    </>}
  </div>;
}

/** RTC 的 32 位 RTP 时钟会回绕，MSE 使用单调递增的媒体时钟。两者均为 90 kHz。 */
function ticks(mode: Packet["mode"], presented: number, stamp: number): number {
  return mode === "rtc" ? (presented - stamp) | 0 : presented - stamp;
}

/** 每次观测按机位采样间隔限定展示窗口，未来帧必须等到浏览器实际呈现。 */
export function matchesPresentation(mode: Packet["mode"], presented: number, stamp: number, windowMs: number): boolean {
  if (!Number.isSafeInteger(presented) || !Number.isSafeInteger(stamp)) return false;
  const elapsed = ticks(mode, presented, stamp);
  return elapsed >= 0 && elapsed < windowMs * 90;
}

/** 每个样本仍须服从从采集开始的一秒总帧龄。 */
interface Timed extends Packet {
  until: number;
}

/** 仅异常状态显示提示，正常空观测和初次等待静默处理。 */
type Display = Packet | "分析暂不可用" | "画面无法对时" | null;

/** 同一个画面的观测和浏览器呈现谁先抵达均可。已消费的较新观测阻止旧框复活。 */
function subscribe(
  video: HTMLVideoElement, control: LiveControl, channel: string, version: string,
  render: (result: Display) => void,
): () => void {
  const abort = new AbortController();
  const { signal } = abort;
  const stream = video.dataset.streamId;
  let callback = 0, timer = 0, presented = NaN, lastFrame = -Infinity;
  let pending: Timed[] = [], latest: number | undefined;
  let segment: string | undefined;
  let newest: number | undefined;
  const retired = new Set<string>();
  let release: (() => void) | undefined;
  let status: Display = null;
  let count = 0;
  const drops = {
    observed: 0, // 新实测中的框数减少，含有效空场。
    window: 0, // 播放时钟已越过本次观测的展示窗口。
    expired: 0, // 采集到展示的总帧龄过期。
    stalled: 0, // 浏览器呈现中断。
    unavailable: 0, // 服务端中断分析或对时失败。
  };
  /** 只在本窗可见框数量减少时记录差额，不存编号、坐标或画面，也不上传到服务端。 */
  function observe(next: number, reason: keyof typeof drops): void {
    if (next < count) {
      drops[reason] += count - next;
      video.dataset.trackingDrops = JSON.stringify(drops);
    }
    count = next;
  }
  if (!stream || !video.requestVideoFrameCallback) {
    render("画面无法对时");
    return /** 浏览器没有可用的呈现时钟。 */ (): void => abort.abort();
  }
  /** 返回离当前呈现位置最近的过去观测。过期或空场都不能回退至更早的非空框。 */
  function draw(): void {
    window.clearTimeout(timer);
    const now = performance.now();
    if (signal.aborted || video.paused || document.hidden || stream !== video.dataset.streamId ||
      !Number.isFinite(presented) || now - lastFrame >= 300) {
      observe(0, "stalled");
      render(null);
      return;
    }
    let nearest: Timed | undefined;
    for (const item of pending) {
      if (ticks(item.mode, presented, item.stamp) < 0) continue;
      if (!nearest || ticks(item.mode, item.stamp, nearest.stamp) > 0) nearest = item;
    }
    if (nearest) latest = nearest.stamp;
    pending = pending.filter(/** 已经呈现的空观测也是一道时序边界。 */
      (item): boolean => item.until > now && (latest === undefined || ticks(item.mode, item.stamp, latest) >= 0));
    if (nearest && nearest.until > now &&
      matchesPresentation(nearest.mode, presented, nearest.stamp, nearest.windowMs)) {
      observe(nearest.boxes.length, "observed");
      render(nearest);
      timer = window.setTimeout(draw, Math.ceil(Math.min(nearest.until, lastFrame + 300) - now));
    } else {
      observe(0, status ? "unavailable" : nearest && nearest.until <= now ? "expired" : "window");
      render(status);
    }
  }
  /** 停止播放或切换代次时立即撤销订阅，后台不续租、不消费迟到包。 */
  function clear(): void {
    window.clearTimeout(timer);
    release?.();
    release = undefined;
    latest = undefined;
    segment = undefined;
    newest = undefined;
    retired.clear();
    presented = NaN;
    pending = [];
    status = null;
    count = 0;
    drops.observed = drops.window = drops.expired = drops.stalled = drops.unavailable = 0;
    delete video.dataset.trackingDrops;
    render(null);
  }
  /** 原画幅与实测框绑定到同一播放连接，按当前呈现时钟选择有效观测。 */
  function frame(now: number, meta: VideoFrameCallbackMetadata): void {
    if (signal.aborted) return;
    if (document.hidden || video.paused || !stream || stream !== video.dataset.streamId) clear();
    else {
      lastFrame = now;
      presented = video.dataset.protocol === "rtc" ? (meta.rtpTimestamp ?? NaN) : Math.round(meta.mediaTime * 90000);
      if (!Number.isSafeInteger(presented)) {
        clear();
        render("画面无法对时");
      } else {
        release ??= control.subscribe({ op: "tracks", id: crypto.randomUUID(), channel, version, stream },
          /** 录入当前控制连接推送的样本，失步或拒绝时不再显示缓存。 */
          (event): void => {
            if (signal.aborted || !release || document.hidden || stream !== video.dataset.streamId) return;
            const packet = event.op === "tracks" ? event.tracks : null;
            if (!packet || packet.mode !== video.dataset.protocol) {
              pending = [];
              latest = undefined;
              status = "分析暂不可用";
            } else {
              if (latest !== undefined && ticks(packet.mode, packet.stamp, latest) < 0) return;
              const incoming = packet.tracking?.segment;
              if (incoming && retired.has(incoming)) return;
              if (segment && incoming !== segment) {
                if (newest !== undefined && ticks(packet.mode, packet.stamp, newest) < 0) return;
                if (!incoming) {
                  pending = [];
                  status = "分析暂不可用";
                  draw();
                  return;
                }
                retired.add(segment);
                // 源时间边界永久拒绝旧帧，额外保存近期代次避免同一时点的迟到包。
                if (retired.size > 32) retired.delete(retired.values().next().value!);
                pending = [];
                latest = undefined;
                render(null);
              }
              segment = incoming;
              if (newest === undefined || ticks(packet.mode, packet.stamp, newest) > 0) newest = packet.stamp;
              status = null;
              const until = performance.now() + 1000 - packet.ageMs;
              pending = [{ ...packet, until }, ...pending.filter(
                /** 仅缓存当前一秒内可能与解码画面匹配的有界样本。 */
                (item): boolean => item.stamp !== packet.stamp,
              )].slice(0, 32);
            }
            draw();
          });
        draw();
      }
    }
    callback = video.requestVideoFrameCallback(frame);
  }
  /** 撤权与组件卸载共同结束本代订阅，不能在下一次呈现时自动重开。 */
  function close(): void {
    abort.abort();
    video.cancelVideoFrameCallback(callback);
    clear();
  }
  /** 短暂缓冲只使当前呈现失效，后续观测仍须等对应视频帧到达才能显示。 */
  function waiting(): void {
    window.clearTimeout(timer);
    presented = NaN;
    pending = [];
    observe(0, "stalled");
    render(null);
  }
  video.addEventListener("waiting", waiting, { signal });
  for (const type of ["pause", "emptied", "ended"]) video.addEventListener(type, clear, { signal });
  document.addEventListener("visibilitychange", clear, { signal });
  control.signal.addEventListener("abort", close, { signal, once: true });
  if (!control.signal.aborted) callback = video.requestVideoFrameCallback(frame);
  return close;
}

/** 仅挂载于已获授权且画面就绪的窗口。热度切换和焦点变化均复用当前订阅。 */
export function LiveTracking({ video, control, channel: { id, version } }: Options): JSX.Element | null {
  const [display, setDisplay] = useState<Display>(null);
  useEffect(/** 每个机位版本及播放连接拥有独立的对时缓冲。 */ () =>
    subscribe(video, control, id, version, setDisplay), [video, control, id, version]);
  if (!display) return null;
  return typeof display === "string"
    ? <span className={styles.analysis} role="status">{display}</span>
    : <TrackingBoxes boxes={display.boxes} tracking={display.tracking} />;
}
