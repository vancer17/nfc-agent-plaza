/**
 * 门店监控单窗。只保留最新合格帧，实景和统计层共用原始画幅位置。
 * 授权、时段和遮挡以边缘返回为准。切换图层不会新建视频订阅。
 */
"use client";

import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type JSX } from "react";
import {
  heatResponse,
  type HeatMetric,
  type HeatPeriod,
  type HeatRange,
  type HeatResponse,
  type MonitorChannel,
} from "@/domain/monitor";
import { PreviewContext } from "./preview-activity";
import { LiveContext } from "./live-control";
import { startVideo, type VideoTransport } from "./live-media";
import { paintHeat, rollingLimit } from "@/domain/heat-display";
import styles from "./monitor-player.module.css";

/** 预览当前门店的一个通道，只有选中窗口可打开热度。 */
type PlayerProps = {
  shopId: string;
  channel: MonitorChannel;
  active: boolean;
  heat: boolean;
  metric: HeatMetric;
  period: HeatPeriod;
  range: HeatRange;
  opacity: number;
  /** 分屏临时隐藏时只保留已经建立的健康流。 */
  parked?: boolean;
  install?: boolean;
  grid?: boolean;
  frozen?: boolean;
  onExpired: () => void;
  onRefresh: () => void;
};

/** 生成固定公开通道请求，不在 URL 传递访问凭据或媒体地址。 */
function endpoint(
  shop: string,
  channel: Pick<MonitorChannel, "id" | "version">,
  args: { after: string } | { metric: HeatMetric; period: HeatPeriod },
  install = false,
): string {
  const params = new URLSearchParams({ shop, channel: channel.id, version: channel.version, ...args });
  return "/api/monitor/" + (install ? "install-frame" : "after" in args ? "frame" : "heat") + "?" + params;
}

/** 常规热层只显示图例；空场、采样与异常才提示状态。 */
function heatSummary(data: HeatResponse): string {
  const { start, end, coverage, status } = data;
  if (status === "disabled") return "未启用热度统计";
  if (status === "missing") return "暂无有效统计";
  if (status === "insufficient" && end - start < 60)
    return "正在积累样本 · " + Math.floor(coverage * (end - start)) + " / 60 秒";
  if (status === "insufficient") return "有效样本不足";
  return status === "empty" ? "无活动记录" : "";
}

/** 时段对应的同机位统计及独立于原始统计的显示上限。 */
type Snapshot = { data: HeatResponse; limit?: number };

/** 密集分屏仅展示当前热度可用性和指标，放大后显示完整时段和覆盖率。 */
function heatBadge(status: HeatResponse["status"], metric: HeatMetric): string {
  switch (status) {
    case "ok": return metric === "dwell" ? "停留" : "经过";
    case "empty": return "无活动";
    case "insufficient": return "样本少";
    case "disabled": return "未启用";
    case "missing": return "缺测";
  }
}

/** 同机位和同指标只订阅一个热度窗口，显示设置不触发重新订阅。 */
function HeatLayer({
  shopId,
  channel,
  metric,
  period,
  range,
  opacity,
  onExpired,
  onRefresh,
}: Pick<
  PlayerProps,
  "shopId" | "channel" | "metric" | "period" | "range" | "opacity" | "onExpired" | "onRefresh"
>): JSX.Element {
  const layer = useRef<HTMLCanvasElement>(null);
  const activity = useContext(PreviewContext);
  const [generation, reset] = useState(0);
  const control = useContext(LiveContext);
  const [result, update] = useState<Snapshot | "overload" | null>();
  const snapshot = result === "overload" ? null : result;
  const { id, version } = channel;
  useEffect(
    /** 订阅代次拥有独立的版本、时段、色阶和失效计时器。 */
    () => {
      if (activity && !activity.canPlay()) return;
      /** 在冻结之前同步释放热层，不依赖 React 提交画面卸载。 */
      function releaseOnHide(release: () => void): () => void {
        let stopped = false;
        const detach = activity?.subscribe(
          /** 短时间往返可能合并渲染，下一帧应重新订阅。 */
          (phase): void => {
            if (phase === "visible" || stopped) return;
            stopped = true;
            release();
            update(undefined);
            reset(generation + 1);
          },
        );
        return /** 同一热层最多发一次关闭消息。 */ (): void => {
          detach?.();
          if (!stopped) release();
        };
      }
      let expiry: number;
      let lastEnd = -1;
      let ceiling: number | undefined;
      let previousMask = "";
      /** 缺测、超时或失去订阅时清除旧图，禁止沿用旧色阶。 */
      function clear(): void {
        window.clearTimeout(expiry);
        ceiling = undefined;
        update(null);
      }
      /** 丢弃乱序数据，同一时段重复推送不会延长最后一个有效快照的寿命。 */
      function receive(data: HeatResponse): void {
        if (data.end < lastEnd || (data.end === lastEnd && data.status === "ok")) return;
        lastEnd = data.end;
        const mask = JSON.stringify([data.blocked, data.exclude]);
        ceiling = rollingLimit(data, metric, mask === previousMask ? ceiling : undefined);
        previousMask = mask;
        update({ data, limit: ceiling });
        window.clearTimeout(expiry);
        expiry = window.setTimeout(clear, 7500);
      }
      expiry = window.setTimeout(clear, 7500);
      if (control && typeof control !== "string" && "subscribe" in control) {
        const unsubscribe = control.subscribe(
          {
            op: "heat",
            id: crypto.randomUUID(),
            channel: id,
            version,
            metric,
            period,
          },
          /** 仅热度消息能够更新颜色层，当前连接的撤权由控制层负责。 */
          (event): void => {
            if (event.op === "heat") receive(event.heat);
            else if (event.op === "error" && event.reason === "overload") {
              window.clearTimeout(expiry);
              update("overload");
            } else clear();
          },
        );
        /** 切换焦点即释放服务器热度订阅和过期守卫。 */
        return releaseOnHide(/** 停止热度推送。 */ (): void => {
          window.clearTimeout(expiry);
          unsubscribe();
        });
      }
      const controller = new AbortController();
      let timer: number;
      /** 仅在未启用实时连接或传输层故障的受控预览中使用同源兼容读取。 */
      async function read(): Promise<void> {
        const started = performance.now();
        try {
          const response = await fetch(endpoint(shopId, { id, version }, { metric, period }), {
            cache: "no-store",
            headers: activity?.headers,
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3500)]),
          });
          if (controller.signal.aborted) return;
          if (response.status === 401) {
            clear();
            onExpired();
            return;
          }
          if ([403, 409, 423].includes(response.status)) {
            clear();
            onRefresh();
            return;
          }
          if (!response.ok) throw new Error("暂无统计");
          const parsed = heatResponse.parse(await response.json());
          if (!controller.signal.aborted) receive(parsed);
        } catch {
          if (controller.signal.aborted) return;
          clear();
        }
        if (!controller.signal.aborted)
          timer = window.setTimeout(read, Math.max(500, 5000 - (performance.now() - started)));
      }
      void read();
      /** 迟到响应不能写入后续授权范围。 */
      return releaseOnHide(/** 取消热度轮询及定时检查。 */ (): void => {
        controller.abort();
        window.clearTimeout(timer);
        window.clearTimeout(expiry);
      });
    },
    [activity, generation, control, shopId, id, version, metric, period, onExpired, onRefresh],
  );
  useEffect(
    /** 不透明度通过 CSS 调整。新数据或空间范围变化时才重新进行双尺度平滑。 */
    (): void => {
      if (layer.current && snapshot?.data.status === "ok") {
        const { data, limit } = snapshot;
        paintHeat(layer.current, limit === undefined ? data : { ...data, reference: limit }, metric, range);
      }
    },
    [snapshot, metric, range],
  );
  const summary = snapshot ? heatSummary(snapshot.data) :
    result === "overload" ? "热度繁忙，请稍后重试" : result === null ? "热度暂不可用" : "正在读取实时统计…";
  const badge = snapshot ? heatBadge(snapshot.data.status, metric) :
    result === "overload" ? "繁忙" : result === null ? "不可用" : "读取中";
  return (
    <>
      {snapshot?.data.status === "ok" && (
        <canvas
          className={styles.map}
          aria-hidden="true"
          ref={layer}
          width={544}
          height={320}
          style={{ opacity: opacity / 100 }}
        />
      )}
      {summary && <span className={styles.legend} role="status" aria-label={summary}>
        <span className={styles.summary}>{summary}</span>
        <span className={styles.badge} aria-hidden="true">{badge}</span>
      </span>}
    </>
  );
}

/** 网关额度已满时保留设备位置。点击重试仅操作当前受限订阅或共享会话。 */
function Busy({ label, retry }: { label: string; retry: () => void }): JSX.Element {
  return (
    <div className={styles.busy} role="status">
      <button type="button" aria-label={"网关繁忙，重试 " + label} onClick={retry}>网关繁忙 · 重试</button>
    </div>
  );
}

/** 商家订阅状态与安装专用入口分离，控制会话恢复后重新建立媒体订阅。 */
export function MonitorPlayer(props: PlayerProps): JSX.Element {
  const control = useContext(LiveContext);
  const [busy, setBusy] = useState(false);
  if (props.install) return <JpegPlayer {...props} />;
  if (!props.channel.online)
    return (
      <div className={styles.screen}>
        <span role="status">设备离线，正在重连…</span>
      </div>
    );
  if (control && typeof control !== "string" && "retry" in control)
    return <Busy label={props.channel.label} retry={control.retry} />;
  if (busy)
    return <Busy label={props.channel.label} retry={/** 只恢复当前机位。 */ (): void => setBusy(false)} />;
  if (!control || control === "fallback") return props.parked ? <></> : <JpegPlayer {...props} />;
  if (typeof control === "string")
    return (
      <div className={styles.screen}>
        <span role="status">{control === "blocked" ? "正在确认预览权限…" : "正在连接…"}</span>
      </div>
    );
  return (
    <StreamPlayer key={control.id + ":" + props.channel.id + ":" + props.channel.version} {...props}
      overloaded={/** 额度拒绝后，控制连接重建也不应自行轮询低帧率接口。 */ (): void => setBusy(true)} />
  );
}

/** 播放额度不足时由窗口持有等待状态，不随传输协议变化而丢失。 */
type StreamProps = PlayerProps & { overloaded: () => void };

/** 仅焦点窗口在兼容播放时有限探测主协议，新帧就绪前保留原解码器。 */
function StreamPlayer(props: StreamProps): JSX.Element {
  const [mode, setMode] = useState<VideoTransport | "jpeg" | "probe">("rtc");
  const activity = useContext(PreviewContext);
  const attempts = useRef(0);
  const eligible = props.active && !props.parked;
  useEffect(
    /** 兼容流运行期间，只在前台且具备 WebRTC 能力时重试。 */
    () => {
      if (!activity || (mode !== "mse" && mode !== "probe") || typeof RTCPeerConnection !== "function") return;
      let timer: number | undefined;
      /** 离开焦点立即结束备用协商，绝不影响原兼容流。 */
      function schedule(visible: boolean): void {
        window.clearTimeout(timer);
        if (!visible || !eligible) {
          if (mode === "probe") setMode("mse");
          return;
        }
        if (mode === "probe") return;
        const delay = [30000, 120000, 300000][attempts.current];
        if (delay) timer = window.setTimeout(
          /** 仅在触发时计数，隐藏和失焦不消耗额度。 */
          (): void => {
            if (activity?.canPlay()) {
              attempts.current++;
              setMode("probe");
            }
          }, delay,
        );
      }
      const detach = activity.subscribe(/** 切换后台时停止探测。 */ (phase): void => schedule(phase === "visible"));
      /** 网络恢复后允许一次及时探测。 */
      function online(): void {
        if (mode === "mse" && eligible && activity?.canPlay()) {
          attempts.current = 1;
          setMode("probe");
        }
      }
      window.addEventListener("online", online);
      return /** 撤权、换店、关闭窗口后不允许重建连接。 */ (): void => {
        window.clearTimeout(timer);
        window.removeEventListener("online", online);
        detach();
      };
    }, [mode, activity, eligible],
  );
  if (mode === "jpeg") return props.parked ? <></> : <JpegPlayer {...props} />;
  /** 探测期间失败或繁忙均沿用正在播放的兼容连接。 */
  function compatible(): void { setMode("mse"); }
  return <>
    {mode !== "mse" && <VideoPlayer key="rtc" {...props} mode="rtc" fallback={compatible}
      heat={mode === "rtc" && props.heat} probing={mode === "probe"}
      recovered={/** 新帧成功呈现后切换至同一 RTC 实例。 */ (): void => setMode("rtc")}
      overloaded={mode === "probe" ? compatible : props.overloaded} />}
    {mode !== "rtc" && <VideoPlayer key="mse" {...props} mode="mse"
      fallback={/** 兼容播放失败才切到末级预览。 */ (): void => setMode("jpeg")} />}
  </>;
}

/** 小窗为热度状态腾出空间。读屏始终使用完整的播放方式。 */
function PlaybackMode({ mode }: { mode: VideoTransport | "jpeg" }): JSX.Element {
  const label = mode === "rtc" ? "实时" : mode === "mse" ? "兼容流" : "低帧率预览";
  return <span className={styles.mode} role="status" aria-live="off" aria-label={label}>
    {label.slice(0, 2)}<span className={styles.summary}>{label.slice(2)}</span>
  </span>;
}

/** 播放焦点和统计图层的切换不影响已经建立的媒体连接。 */
function VideoPlayer(props: StreamProps & {
  mode: VideoTransport; fallback: () => void; probing?: boolean; recovered?: () => void;
}): JSX.Element {
  const { channel, mode, active, heat, metric, period } = props;
  const { id, version } = channel;
  const control = useContext(LiveContext);
  const activity = useContext(PreviewContext);
  const player = useRef<HTMLVideoElement>(null);
  const subscription = useRef<ReturnType<typeof startVideo> | null>(null);
  const [ratio, setRatio] = useState(0);
  const sync = useRef<(() => void) | null>(null);
  const enabled = useEffectEvent(/** 以最新布局决策处理迟到事件。 */ (): boolean => !props.parked);
  const recovered = useEffectEvent(/** 新帧才能完成协议回升。 */ (): void => {
    if (props.probing) props.recovered?.();
  });
  const current = useEffectEvent(
    /** 获取协商期间变化的最新焦点。 */
    (): boolean => active,
  );
  const fallback = useEffectEvent(
    /** 当前订阅出现兼容性问题时才尝试下一层。 */
    (): void => props.fallback(),
  );
  const overloaded = useEffectEvent(
    /** 当前机位超额时只停这一格。 */
    (): void => props.overloaded(),
  );
  useEffect(
    /** 播放器仅依赖授权、版本及传输方式。 */
    () => {
      const video = player.current;
      if (!video || !activity || !control || typeof control === "string" || !("subscribe" in control)) return;
      let visible = false;
      /** 页面和分屏必须同时可见。已建立媒体复用原连接，隐藏期间不新建。 */
      function update(): void {
          if (!video || !activity || !control || typeof control === "string" || !("subscribe" in control)) return;
          visible = activity.canPlay() && enabled();
          if (!visible && video.parentElement) video.parentElement.style.opacity = "0";
          if (control.signal.aborted) return;
          if (subscription.current) subscription.current.visibility(visible);
          else if (visible) {
            subscription.current = startVideo({
              video,
              control,
              channel: id,
              version,
              mode,
              present: /** 同步遮盖画面与热层，防止冻结后短暂展示旧帧。 */ (ratio): void => {
                if (video.parentElement) video.parentElement.style.opacity = ratio ? "1" : "0";
                setRatio(ratio);
                if (ratio) recovered();
              },
              active: /** 从媒体事件读取焦点。 */ (): boolean => current(),
              fallback: /** 不在后台分配新通道。 */ (): void => {
                subscription.current = null;
                if (visible && !document.hidden) fallback();
              },
              overloaded: /** 额度不足需要等待重试。 */ (): void => overloaded(),
            });
          }
      }
      sync.current = update;
      const unsubscribe = activity.subscribe(update);
      /** 在连接变化前关闭旧媒体流并清除浏览器解码队列。 */
      return (): void => {
        sync.current = null;
        unsubscribe();
        subscription.current?.close();
        subscription.current = null;
      };
    },
    [activity, control, id, version, mode],
  );
  useLayoutEffect(
    /** 重新显示前先遮住旧帧，等待媒体时间推进。 */
    (): void => { sync.current?.(); },
    [props.parked],
  );
  useEffect(
    /** 分屏焦点更新仅调整服务端优先级。 */
    (): void => {
      subscription.current?.focus(active);
    },
    [active],
  );
  const aspect = ratio || 16 / 9;
  return (
    <div className={styles.screen} aria-hidden={props.probing || undefined} style={props.probing ? { opacity: 0 } : undefined}>
      <div
        className={styles.source}
        style={{ aspectRatio: aspect, width: "min(100cqw, " + aspect * 100 + "cqh)", opacity: ratio ? 1 : 0 }}
      >
        <video
          ref={player}
          aria-label={channel.label + " 实时预览"}
          muted
          autoPlay
          playsInline
          disablePictureInPicture
          disableRemotePlayback
        />
        {!!ratio && active && heat && channel.heatmap && <HeatLayer key={metric + period} {...props} />}
      </div>
      {ratio ? (
        <PlaybackMode mode={mode} />
      ) : (
        <span className={styles.connecting} role="status">
          {mode === "rtc" ? "正在连接…" : "正在连接兼容流…"}
        </span>
      )}
    </div>
  );
}

/** 可见窗口读取最新遮挡帧。焦点决定频率，过期、暂停、断流和撤权均主动清屏。 */
function JpegPlayer({
  shopId,
  channel,
  active,
  heat,
  metric,
  period,
  range,
  opacity,
  onExpired,
  onRefresh,
  install = false,
  grid = false,
  frozen = false,
}: PlayerProps): JSX.Element {
  const activity = useContext(PreviewContext);
  const picture = useRef<HTMLCanvasElement>(null);
  const [ratio, setRatio] = useState(0);
  const [waiting, setWaiting] = useState(true);
  const [frameAge, setFrameAge] = useState(0);
  const [stale, setStale] = useState(false);
  const [held, setHeld] = useState(false);
  const visibleFrame = ratio > 0 && !stale && (!held || frozen);
  const holding = useEffectEvent(
    /** 取景定格时保留当前遮挡帧，继续验权和确认设备在线。 */
    (): boolean => install && frozen,
  );
  const delay = useEffectEvent(
    /** 仅焦点与非焦点的轮询间隔不同，不中断游标。 */
    (): number => (active ? 220 : 550),
  );
  const { id, version } = channel;
  useEffect(
    /** 一次只允许一个未完成的请求，不积压帧。 */
    () => {
      const canvas = picture.current;
      if (!canvas) return;
      let cursor = "",
        next: number,
        expiry: number,
        purge: number,
        received = Number.NaN;
      let task = new AbortController();
      /** 清除失效画面，强制下一次取回完整帧。 */
      function clear(): void {
        window.clearTimeout(expiry);
        window.clearTimeout(purge);
        cursor = "";
        canvas?.getContext("2d")?.clearRect(0, 0, 544, 320);
        setRatio(0);
        setWaiting(false);
      }
      /** 帧满一秒立刻隐藏。低帧率下等待下一次轮询，短暂空隙不卸载统计层或替换手动定格。 */
      function hideExpired(): void {
        setStale(true);
        if (!holding()) {
          canvas?.getContext("2d")?.clearRect(0, 0, 544, 320);
          received = Number.NaN;
        }
        purge = window.setTimeout(clear, 650);
      }
      /** 超时和 204 都不延长最后一帧的寿命。 */
      async function poll(): Promise<void> {
        const signal = task.signal;
        if (signal.aborted || document.hidden) return;
        const start = performance.now();
        let interval = delay();
        try {
          const response = await fetch(endpoint(shopId, { id, version }, { after: cursor }, install), {
            cache: "no-store",
            headers: activity?.headers,
            signal: AbortSignal.any([signal, AbortSignal.timeout(1800)]),
          });
          if (signal.aborted) return;
          if (response.status === 401) {
            clear();
            onExpired();
            task.abort();
            return;
          }
          if ([403, 409, 423].includes(response.status)) {
            clear();
            onRefresh();
            interval = 3000;
            return;
          }
          if (response.status === 204) return;
          if (!response.ok) throw new Error("没有有效画面");
          const w = Number(response.headers.get("x-source-width")),
            h = Number(response.headers.get("x-source-height"));
          const age = Number(response.headers.get("x-frame-age")),
            current = response.headers.get("x-frame-cursor");
          if (!(w > 0 && h > 0 && age >= 0 && current)) throw new Error("画幅信息异常");
          const keep = holding() && !!cursor && Number.isFinite(received);
          const bitmap = keep ? undefined : await createImageBitmap(await response.blob());
          if (keep) await response.body?.cancel();
          try {
            if (signal.aborted) return;
            const remaining = 1000 - age - (performance.now() - start);
            if (remaining <= 0 || document.hidden) {
              clear();
              return;
            }
            const ctx = canvas?.getContext("2d");
            if (!ctx) throw new Error("当前浏览器无法显示预览");
            const freeze = holding() && !!cursor && Number.isFinite(received);
            if (bitmap && !freeze) {
              ctx.drawImage(bitmap, 0, 0, 544, 320);
              received = start - age;
            }
            if (install) {
              setHeld(!bitmap || freeze);
              setFrameAge(Math.round(performance.now() - received));
            }
            cursor = current;
            setStale(false);
            setWaiting(false);
            setRatio(w / h);
            window.clearTimeout(expiry);
            window.clearTimeout(purge);
            expiry = window.setTimeout(hideExpired, remaining);
          } finally {
            bitmap?.close();
          }
        } catch {
          if (!signal.aborted) {
            clear();
            interval = 1800;
          }
        } finally {
          if (!signal.aborted && !document.hidden) next = window.setTimeout(poll, interval);
        }
      }
      /** 在页面进入后台和浏览器缓存前即清除敏感帧。 */
      function pause(): void {
        task.abort();
        window.clearTimeout(next);
        clear();
      }
      /** 回到前台后从空游标重新检查会话。 */
      function visible(): void {
        if (document.hidden) pause();
        else if (task.signal.aborted) {
          task = new AbortController();
          void poll();
        }
      }
      const unsubscribe = activity?.subscribe(
        /** 逐帧请求不需要保活，恢复时也必须等待目录校验完成。 */
        (phase): void => {
          if (phase !== "visible") pause();
          else if (task.signal.aborted) visible();
          else void poll();
        },
      );
      if (!activity) {
        document.addEventListener("visibilitychange", visible);
        window.addEventListener("pagehide", pause);
        window.addEventListener("pageshow", visible);
        if (document.hidden) pause();
        else void poll();
      }
      /** 关闭、换路和卸载时释放订阅与超时守卫。 */
      return () => {
        unsubscribe?.();
        document.removeEventListener("visibilitychange", visible);
        window.removeEventListener("pagehide", pause);
        window.removeEventListener("pageshow", visible);
        task.abort();
        window.clearTimeout(next);
        window.clearTimeout(expiry);
        window.clearTimeout(purge);
      };
    },
    [activity, shopId, id, version, onExpired, onRefresh, install],
  );
  return (
    <div className={styles.screen}>
      <div
        hidden={!visibleFrame}
        className={styles.source}
        style={{ aspectRatio: ratio || 1, width: `min(100cqw, ${ratio * 100}cqh)` }}
      >
        <canvas ref={picture} aria-label={channel.label + " 实时预览"} width={544} height={320} />
        {install && grid && <div className={styles.grid} aria-hidden="true" />}
        {install && ratio > 0 && (
          <span className={styles.legend}>
            {frozen ? "已定格" : "实时取景"} · 帧龄约 {frameAge} ms
          </span>
        )}
        {!install && ratio > 0 && active && heat && channel.heatmap && (
          <HeatLayer
            key={metric + period}
            {...{ shopId, channel, metric, period, range, opacity, onExpired, onRefresh }}
          />
        )}
      </div>
      {!install && visibleFrame && <PlaybackMode mode="jpeg" />}
      {!visibleFrame && (
        <span role="status">
          {waiting
            ? install
              ? "正在连接…"
              : "正在连接低帧率预览…"
            : ratio > 0
              ? "等待新帧…"
              : channel.online
                ? "画面中断，正在重连…"
                : "设备离线，正在重连…"}
        </span>
      )}
    </div>
  );
}
