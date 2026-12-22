/**
 * 门店监控单窗。只保留最新合格帧，实景和统计层共用原始画幅位置。
 * 授权、时段和遮挡以边缘返回为准。切换图层不会新建视频订阅。
 */
"use client";

import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type JSX } from "react";
import { flushSync } from "react-dom";
import {
  analysisPayload,
  jpegHeader,
  heatResponse,
  type HeatMetric,
  type HeatPeriod,
  type HeatRange,
  type HeatResponse,
  type MonitorChannel,
} from "@/domain/monitor";
import { PreviewContext } from "./preview-activity";
import { isAccessError, LiveContext, OVERLOAD_CODE } from "./live-control";
import { parseJpeg, type JpegPacket } from "./jpeg";
import { startVideo, type VideoTransport } from "./live-media";
import { RuleLayer, useRules, type DraftTarget, type Rules } from "./rule-layer";
import { LiveTracking, TrackingBoxes } from "./tracking";
import { paintHeat, rollingLimit } from "@/domain/heat-display";
import styles from "./monitor-player.module.css";

/** 预览当前门店的一个通道，只有选中窗口可打开热度。 */
type PlayerOptions = {
  shopId: string;
  channel: MonitorChannel;
  active: boolean;
  heat: boolean;
  metric: HeatMetric;
  period: HeatPeriod;
  range: HeatRange;
  opacity: number;
  lines?: "brief" | "detail";
  /** 当前任务保存的标定草稿，仅在来源与版本一致时叠加。 */
  draft?: DraftTarget;
  onDismissDraft?: () => void;
  /** 由当前账号授权、可见性和机位分析状态决定，安装取景永远不订阅。 */
  tracking?: boolean;
  /** 分屏临时隐藏时只保留已经建立的健康流。 */
  parked?: boolean;
  install?: boolean;
  grid?: boolean;
  frozen?: boolean;
  onExpired: () => void;
  onRefresh: () => void;
};

/** 每个通道在传输方式切换时复用同一份已核实的标线。 */
type PlayerProps = PlayerOptions & { rules?: Rules };

/** 生成固定公开通道请求，不在 URL 传递访问凭据或媒体地址。 */
function endpoint(
  shop: string,
  channel: Pick<MonitorChannel, "id" | "version">,
  args: { after: string } | { metric: HeatMetric; period: HeatPeriod },
  install = false,
  analysis = false,
): string {
  const params = new URLSearchParams({ shop, channel: channel.id, version: channel.version, ...args });
  return "/api/monitor/" + (install ? "install-frame" : analysis ? "analysis" : "after" in args ? "frame" : "heat") + "?" + params;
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
export function MonitorPlayer(options: PlayerOptions): JSX.Element {
  const rules = useRules(options);
  const props = { ...options, rules };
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
  if (!control || control === "fallback")
    return props.parked ? <></> : <JpegPlayer key={props.tracking ? "analysis" : "frame"} {...props} />;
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
  if (mode === "jpeg") return props.parked ? <></> :
    <JpegPlayer key={props.tracking ? "analysis" : "frame"} {...props} />;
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
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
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
    [activity, control, id, version, mode, video],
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
          ref={setVideo}
          aria-label={channel.label + " 实时预览"}
          muted
          autoPlay
          playsInline
          disablePictureInPicture
          disableRemotePlayback
        />
        {!!ratio && active && heat && channel.heatmap && <HeatLayer key={metric + period} {...props} />}
        {!!ratio && !props.probing && props.rules &&
          <RuleLayer rules={props.rules} aspect={aspect} detail={props.lines === "detail"} />}
        {!!ratio && video && props.tracking && !props.parked && !props.probing &&
          control && typeof control !== "string" && "subscribe" in control &&
          <LiveTracking key={[props.shopId, channel.id, channel.version, control.id].join(":")}
            video={video} control={control} channel={channel} />}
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

/** 抽帧结果只属于同一响应的 JPEG。缺失与真实空观测分开处理。 */
type Analysis = Pick<JpegPacket["info"], "boxes" | "tracking"> | "等待同步" | "分析暂不可用";

/** 可见窗口读取最新遮挡帧。过期、暂停、断流和撤权均主动清屏。 */
function JpegPlayer({
  shopId,
  channel,
  active,
  heat,
  metric,
  period,
  range,
  opacity,
  rules,
  lines,
  tracking,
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
  const [result, setResult] = useState<Analysis>("等待同步");
  const analysis = !install && !!tracking;
  const control = useContext(LiveContext);
  const live = !install && control && typeof control !== "string" && "media" in control ? control : null;
  const visibleFrame = ratio > 0 && !stale && (!held || frozen);
  const holding = useEffectEvent(
    /** 取景定格时保留当前遮挡帧，继续验权和确认设备在线。 */
    (): boolean => install && frozen,
  );
  const focused = useEffectEvent(
    /** 连接时使用窗口当前焦点。 */
    (): boolean => active,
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
        setResult("等待同步");
      }
      /** 帧满一秒立刻隐藏。低帧率下等待下一帧，短暂空隙不卸载统计层或替换手动定格。 */
      function hideExpired(): void {
        setStale(true);
        setResult("等待同步");
        if (!holding()) {
          canvas?.getContext("2d")?.clearRect(0, 0, 544, 320);
          received = Number.NaN;
        }
        purge = window.setTimeout(clear, 650);
      }
      let backoff = 500;
      /** 每次只解码一张图。绘制前再次确认会话、焦点和帧龄。 */
      async function draw(packet: JpegPacket, start: number, signal: AbortSignal): Promise<void> {
        const { width, height, ageMs, cursor: current, boxes, tracking } = packet.info;
        const keep = holding() && !!cursor && Number.isFinite(received);
        const bitmap = keep ? undefined : await createImageBitmap(packet.image);
        try {
          if (signal.aborted || document.hidden) return;
          const remaining = 1000 - ageMs - (performance.now() - start);
          if (remaining <= 0) return;
          const ctx = canvas?.getContext("2d");
          if (!ctx) throw new Error("当前浏览器无法显示预览");
          const freeze = holding() && !!cursor && Number.isFinite(received);
          if (bitmap && !freeze) {
            if (bitmap.width !== 544 || bitmap.height !== 320) throw new Error("画幅不匹配");
            ctx.drawImage(bitmap, 0, 0, 544, 320);
            received = start - ageMs;
          }
          if (install) {
            setHeld(!bitmap || freeze);
            setFrameAge(Math.round(performance.now() - received));
          }
          cursor = current;
          /** 画面和当帧观测在同一次浏览器绘制中生效。 */
          function present(): void {
            setStale(false);
            setWaiting(false);
            setRatio(width / height);
            if (analysis) setResult(boxes ? { boxes, tracking } : "等待同步");
          }
          if (analysis) flushSync(present);
          else present();
          window.clearTimeout(expiry);
          window.clearTimeout(purge);
          expiry = window.setTimeout(hideExpired, remaining);
        } finally {
          bitmap?.close();
        }
      }

      /** 独占安装取景和控制连接不可用期间，通过服务端等待下一帧事件。 */
      async function follow(signal: AbortSignal): Promise<void> {
        while (!signal.aborted && !document.hidden) {
          try {
            const response = await fetch(endpoint(shopId, { id, version }, { after: cursor }, install, analysis), {
              cache: "no-store", headers: activity?.headers, signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
            });
            if (signal.aborted) return;
            if ([401, 403, 409, 423].includes(response.status)) {
              clear();
              if (response.status === 401) onExpired();
              else {
                onRefresh();
                next = window.setTimeout(startPreview, 3000);
              }
              return;
            }
            // 无新帧仍属正常等待，不清画面或续期；即使服务端立即返回也不得忙循环。
            if (response.status === 204) {
              next = window.setTimeout(startPreview, 200);
              return;
            }
            if (!response.ok) throw new Error("等待新画面");
            const start = performance.now();
            const image = await response.blob();
            const info = jpegHeader.parse({
              ok: true, width: Number(response.headers.get("x-source-width")),
              height: Number(response.headers.get("x-source-height")), length: image.size,
              ageMs: Number(response.headers.get("x-frame-age") ?? -1), cursor: response.headers.get("x-frame-cursor"),
            });
            const raw = response.headers.get("x-analysis-boxes");
            const metadata = response.headers.get("x-analysis-tracking");
            const analysisVersion = response.headers.get("x-analysis-version");
            const parsed = analysis ? analysisPayload.safeParse({
              ...(raw !== null ? { boxes: JSON.parse(raw) } : {}),
              ...(metadata !== null ? { tracking: JSON.parse(metadata) } : {}),
              ...(analysisVersion !== null ? { analysisVersion: Number(analysisVersion) } : {}),
            }) : undefined;
            await draw({ info: { ...info, ...(parsed?.success ? parsed.data : {}) }, image }, start, signal);
            if (!signal.aborted && parsed && !parsed.success) setResult("分析暂不可用");
            backoff = 500;
          } catch {
            if (signal.aborted) return;
            clear();
            if (analysis) setResult("分析暂不可用");
            next = window.setTimeout(startPreview, backoff);
            backoff = Math.min(8000, backoff * 2);
            return;
          }
        }
      }

      /** 建立一次订阅，合并尚未开始解码的画面，失去授权时立即清除。 */
      function startPreview(): void {
        const signal = task.signal;
        if (signal.aborted || document.hidden) return;
        if (!live) {
          void follow(signal);
          return;
        }
        const target = { channel: id, version, id: crypto.randomUUID() };
        const socket = live.media(target, focused(), analysis);
        let pending: { packet: JpegPacket; start: number } | undefined;
        let drawing = false;
        /** 慢解码器最多持有一张在途画面和一张最新画面。 */
        async function drain(): Promise<void> {
          if (drawing) return;
          drawing = true;
          try {
            while (pending && !signal.aborted) {
              const frame = pending;
              pending = undefined;
              await draw(frame.packet, frame.start, signal);
            }
          } catch {
            socket.close(4000);
          } finally {
            drawing = false;
          }
        }
        /** 关闭媒体连接和服务器端的窗口任务。 */
        function release(): void {
          pending = undefined;
          socket.close();
        }
        signal.addEventListener("abort", release, { once: true });
        socket.onmessage =
          /** 处理当前连接的完整媒体消息。 */
          (event: MessageEvent<unknown>): void => {
            if (signal.aborted || live.signal.aborted || document.hidden) return;
            try {
              pending = { packet: parseJpeg(event.data, analysis), start: event.timeStamp };
              backoff = 500;
              void drain();
            } catch {
              socket.close(4000);
            }
          };
        socket.onclose =
          /** 权限和配额交给控制层处理，只有临时断流才退避重连。 */
          (event): void => {
            if (signal.aborted) return;
            task.abort();
            clear();
            if (live.signal.aborted) return;
            if (isAccessError(event.code) || event.code === OVERLOAD_CODE) {
              live.reject(event.code);
              return;
            }
            task = new AbortController();
            next = window.setTimeout(startPreview, backoff);
            backoff = Math.min(8000, backoff * 2);
          };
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
          startPreview();
        }
      }
      live?.signal.addEventListener("abort", pause, { once: true });
      const unsubscribe = activity?.subscribe(
        /** 恢复前先等待目录验证完成。 */
        (phase): void => {
          if (phase !== "visible") pause();
          else if (task.signal.aborted) visible();
          else startPreview();
        },
      );
      if (!activity) {
        document.addEventListener("visibilitychange", visible);
        window.addEventListener("pagehide", pause);
        window.addEventListener("pageshow", visible);
        if (document.hidden) pause();
        else startPreview();
      }
      /** 关闭、换路和卸载时释放订阅与超时守卫。 */
      return () => {
        unsubscribe?.();
        live?.signal.removeEventListener("abort", pause);
        document.removeEventListener("visibilitychange", visible);
        window.removeEventListener("pagehide", pause);
        window.removeEventListener("pageshow", visible);
        task.abort();
        window.clearTimeout(next);
        window.clearTimeout(expiry);
        window.clearTimeout(purge);
      };
    },
    [activity, shopId, id, version, onExpired, onRefresh, install, analysis, live],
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
        {visibleFrame && rules && <RuleLayer rules={rules} aspect={ratio} detail={lines === "detail"} />}
        {visibleFrame && analysis && typeof result !== "string" && result.boxes &&
          <TrackingBoxes boxes={result.boxes} tracking={result.tracking} />}
      </div>
      {analysis && visibleFrame && result === "分析暂不可用" &&
        <span className={styles.analysis} role="status">{result}</span>}
      {!install && visibleFrame && <PlaybackMode mode="jpeg" />}
      {!visibleFrame && (
        <span role="status">
          {analysis && typeof result === "string" ? result : waiting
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
