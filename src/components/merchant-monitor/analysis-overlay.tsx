/** 机位叠层。WebRTC 只读呈现时钟，结果绘制不经过 React 视频墙的渲染周期。 */
import { UsersRound } from "lucide-react";
import { useEffect, useId, useRef, type RefObject } from "react";
import type { AnalysisItem, AnalysisRule } from "@/domain/monitor-analytics";
import { PresentationClock } from "./analysis-clock";
import { paintBoxes, paintHeat, paintRules, resizeLayer } from "./analysis-drawing";
import type { AnalysisFeed, AnalysisUpdate, Layers } from "./analysis-feed";
import { fitPicture } from "./analysis-geometry";
import { DisplayNumbers } from "./analysis-numbering";
import { BoxSmoother } from "./analysis-smoothing";
import styles from "./camera-player.module.css";

/** 仅在开关可用性或热力是否已绘制发生变化时告知视频墙。 */
export type HeatState = "other" | "available" | "visible";
export type ReportHeat = (id: string, state?: HeatState) => void;

/** 播放器只传递当前媒体元素与来源，不接收叠层状态。 */
interface OverlayProps {
  video: RefObject<HTMLVideoElement | null>;
  feed: AnalysisFeed;
  layers: Layers;
  id: string;
  name: string;
  onDetails?: () => void;
  onHeatState?: ReportHeat;
  sourceId: string;
  quality: AnalysisRule["quality"];
}

/** 画面序号、人数和详情共用已对时的观测，热力单独按最近一次有效快照刷新。 */
export function AnalysisOverlay({ video, feed, layers, id, name, sourceId, quality, onDetails, onHeatState }: OverlayProps) {
  const picture = useRef<HTMLDivElement>(null);
  const graphics = useRef<HTMLDivElement>(null);
  const regions = useRef<HTMLCanvasElement>(null);
  const tracks = useRef<HTMLCanvasElement>(null);
  const heatmap = useRef<HTMLCanvasElement>(null);
  const counter = useRef<HTMLButtonElement>(null);
  const description = useId();
  const badge = useRef<HTMLSpanElement>(null);
  const status = useRef<HTMLSpanElement>(null);
  const { boxes: showBoxes, regions: showRegions, counts: showCounts } = layers;
  const metric = useRef(layers.heat);
  const refreshHeat = useRef<(() => void) | null>(null);

  useEffect(/** 切换热力时复用上次有效快照，不清空 RTP 时钟或重建分析订阅。 */ () => {
    metric.current = layers.heat;
    refreshHeat.current?.();
  }, [layers.heat]);

  useEffect(/** 机位、来源与码流共同界定一次画面订阅。 */ () => {
    const player = video.current!, rect = picture.current!, planes = graphics.current!;
    const rules = regions.current!, boxes = tracks.current!, heat = heatmap.current!;
    const chip = counter.current!, counts = badge.current!, note = status.current!;
    const timed = typeof player.requestVideoFrameCallback === "function";
    let clock = new PresentationClock();
    const numbers = new DisplayNumbers();
    let labels: ReadonlyMap<number, number> | undefined;
    const smoother = new BoxSmoother();
    let active: AnalysisRule | undefined, current: AnalysisItem | undefined, painted: AnalysisItem | undefined;
    let aligned: AnalysisItem | undefined;
    let shown: number | undefined, frame: number | undefined;
    let last = 0, limit = 500, expiration = 0, timeout = 0;
    let connected = true, width = 0, lastHeat = 0, observedAt = 0;
    let alignedAt = performance.now(), outOfSync = false;

    let state: HeatState | undefined;
    function reportHeat(): void {
      const next = !active ? undefined : active.quality !== quality ? "other" : heat.hidden || planes.hidden ? "available" : "visible";
      if (next === state) return;
      state = next;
      onHeatState?.(id, state);
    }

    /** 撤下已绘制的框；无需在每个视频帧上重绘同一批轨迹。 */
    function erase(): void {
      window.clearTimeout(expiration);
      if (painted) paintBoxes(boxes, []);
      painted = undefined;
    }

    /** 即使检测进程还在发包，视频停帧也不能让最新检测倒贴到过期画面。 */
    function align(): void {
      const now = performance.now();
      const sample = shown === undefined || now - last > limit ? undefined : clock.match(shown, now, limit);
      if (sample) {
        alignedAt = now;
        aligned = sample.item;
      }
      const delayed = now - alignedAt > 1200;
      const changed = delayed !== outOfSync;
      outOfSync = delayed;
      if (!sample) {
        const wasVisible = !!painted;
        if (wasVisible) erase();
        if (wasVisible || changed) details();
        return;
      }
      if (sample.item === painted) return;
      window.clearTimeout(expiration);
      painted = sample.item;
      if (painted.summary && active) {
        labels = numbers.assign(painted.boxes);
        paintBoxes(boxes, smoother.update(painted, active.fps), labels);
      } else {
        labels = undefined;
        smoother.clear();
        paintBoxes(boxes, []);
      }
      details();
      expiration = window.setTimeout(() => { erase(); details(); }, sample.until - now);
    }

    /** 播放器换比例、全屏、分屏、切换显示器后重算黑边。 */
    function resize(): void {
      const area = fitPicture(player.clientWidth, player.clientHeight, player.videoWidth, player.videoHeight);
      // 即使尚未标定或正在预览另一条码流，选中边框及提示也应贴合真实视频边界。
      width = area?.width ?? player.clientWidth;
      rect.style.left = (area?.left ?? 0) + "px";
      rect.style.top = (area?.top ?? 0) + "px";
      rect.style.width = area ? area.width + "px" : "100%";
      rect.style.height = area ? area.height + "px" : "100%";
      planes.hidden = !area || active?.quality !== quality;
      rules.hidden = planes.hidden || !showRegions;
      if (!area || planes.hidden) {
        boxes.width = rules.width = 1;
        details();
        return;
      }
      // 预览不再标注统计文字，区域只在标定或画幅变化时绘制。
      if (showRegions && active) {
        resizeLayer(rules, area.width, area.height);
        paintRules(rules, active, "preview");
      }
      if (showBoxes) resizeLayer(boxes, area.width, area.height);
      painted = undefined;
      align();
      details();
    }

    /** 断开、异常与过期立即撤下上一批人数和热力，避免把缺测解释成空场。 */
    function reset(message: string): void {
      window.clearTimeout(timeout);
      erase();
      clock.clear();
      numbers.clear();
      labels = undefined;
      smoother.clear();
      aligned = undefined;
      feed.present(id);
      heat.hidden = true;
      reportHeat();
      lastHeat = 0;
      alignedAt = performance.now();
      outOfSync = false;
      current = undefined;
      chip.hidden = true;
      counts.textContent = "";
      note.textContent = message;
    }

    /** 只在观测更新时写统计和热力；无 RTP 元数据时保留可信的静态汇总。 */
    function details(): void {
      if (!active || !current) return;
      const mode = metric.current;
      const grid = mode === "daily" ? current.dayHeat : current.heat;
      const same = quality === active.quality;
      const delayed = showBoxes && (!timed || shown === undefined || outOfSync);
      // 等待下一次对时期间保留上一次已呈现的数字，禁止未播放的未来观测提前改变人数。
      const observation = same && showBoxes && !delayed ? aligned : current;
      const summary = observation?.summary;
      const recent = (showBoxes && !painted) || !!observation?.boxes.some(box => box.state === "held");
      feed.present(id, active, summary, recent, observation === aligned ? labels : undefined);
      const totals = width >= 380 && active.door && summary && summary.doorStatus !== "unreliable" && summary.doorStatus !== "empty"
        ? (summary.doorStatus === "partial" ? " · 已确认进 " : " · 今日进 ") + summary.entries + "　出 " + summary.exits : "";
      const asOf = width >= 270 && (!same || delayed) ?
        " · " + new Date(observedAt).toTimeString().slice(0, 8) : "";
      const prefix = recent ? "最近 " : width < 270 ? "" : "当前 ";
      const text = showCounts && summary ? prefix + summary.current + " 人" + totals + asOf : "";
      chip.hidden = !text;
      if (counts.textContent !== text) counts.textContent = text;
      if (same && mode !== "off" && grid && grid.validSeconds >= 60) {
        const now = performance.now();
        if (heat.hidden || now - lastHeat >= 1000) {
          paintHeat(heat, grid, mode === "daily" ? "dwell" : mode);
          lastHeat = now;
        }
        heat.hidden = false;
      } else heat.hidden = true;
      reportHeat();
      const reason = !same && (showBoxes || showRegions || mode !== "off")
        ? "请切换到分析画面"
        : delayed ? "画面分析暂未同步，已隐藏检测框"
        : mode !== "off" && heat.hidden ? grid ? "正在生成热力图" : "暂无热力数据"
        : showCounts && observation && !summary ? "暂无人数数据"
        : summary && summary.current > 200 ? "仅显示前 200 个框"
        : current.reduced ? "分析更新较慢" : "";
      if (note.textContent !== reason) note.textContent = reason;
    }

    /** 对时使用浏览器实际提交的帧，不阻塞浏览器继续呈现视频。 */
    function present(now: number, metadata: VideoFrameCallbackMetadata): void {
      if (!connected || active?.quality !== quality) return;
      const hadClock = shown !== undefined;
      shown = metadata.rtpTimestamp;
      last = now;
      if (hadClock && shown === undefined) {
        clock.clear();
        smoother.clear();
        aligned = undefined;
      }
      align();
      if (hadClock !== (shown !== undefined)) details();
      frame = player.requestVideoFrameCallback(present);
    }

    /** 权威配置、服务重启及旧版观测分别处理。重复快照不续期。 */
    function receive({ rule, item, error }: AnalysisUpdate): void {
      const previous = active;
      active = rule?.sourceId === sourceId ? rule : undefined;
      limit = active?.door ? 350 : 500;
      // 本地保存和远端配置刷新都会重新传入规则对象。同一修订内只更新展示名，
      // 保留原帧的同步时钟、序号和过期时间。缺包或撤权仍走下方清理。
      if (!item && !error && previous && active && previous.revision === active.revision &&
          previous.quality === active.quality && previous.zones.length === active.zones.length &&
          active.zones.every((zone, i) => zone.key === previous.zones[i].key)) {
        details();
        return;
      }
      if (previous !== active) {
        reset("");
        resize();
        if (frame !== undefined) player.cancelVideoFrameCallback(frame);
        shown = undefined;
        frame = active?.quality === quality && showBoxes && timed
          ? player.requestVideoFrameCallback(present) : undefined;
      }
      if (!active || !item) {
        if (!error) clock = new PresentationClock();
        reset(error || (active ? "分析连接中" : ""));
        return;
      }
      if (!clock.accept(item, performance.now(), limit)) return;
      if (item.status !== "ok" || item.ageMs >= 2000) {
        reset(item.status === "starting" ? "分析启动中" : item.status === "offline" ? "分析离线" : "分析延迟");
        return;
      }
      if (current && current.streamEpoch !== item.streamEpoch) {
        erase();
        aligned = undefined;
        numbers.clear();
        labels = undefined;
        smoother.clear();
        alignedAt = performance.now();
        outOfSync = false;
        heat.hidden = true;
      }
      current = item;
      observedAt = Date.now() - item.ageMs;
      if (active.quality === quality && showBoxes) align();
      else clock.clear();
      details();
      window.clearTimeout(timeout);
      timeout = window.setTimeout(/** 长时间无有效数据时独立过期。 */ () => reset("分析延迟"), 2000 - item.ageMs);
    }

    /** 浏览器等待关键帧或主动暂停时丢弃先前的帧时钟。 */
    function stall(): void {
      shown = undefined;
      reset("");
    }
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(resize);
    observer?.observe(player);
    player.addEventListener("resize", resize);
    player.addEventListener("waiting", stall);
    player.addEventListener("pause", stall);
    player.addEventListener("emptied", stall);
    refreshHeat.current = /** 已切换指标的热力图可立即更新，正常推送仍每秒绘制一次。 */ () => {
      heat.hidden = true;
      details();
    };
    resize();
    const unsubscribe = feed.subscribe(id, receive);
    return /** 仅取消当前格的订阅和绘制，不接触播放会话。 */ () => {
      connected = false;
      refreshHeat.current = null;
      observer?.disconnect();
      unsubscribe();
      player.removeEventListener("resize", resize);
      player.removeEventListener("waiting", stall);
      player.removeEventListener("pause", stall);
      player.removeEventListener("emptied", stall);
      if (frame !== undefined) player.cancelVideoFrameCallback(frame);
      active = undefined;
      reset("");
    };
  }, [video, feed, showBoxes, showRegions, showCounts, id, sourceId, quality, onHeatState]);

  return <div ref={picture} className={styles.picture}>
    <div ref={graphics} aria-hidden>
      <canvas ref={heatmap} width={34} height={20} hidden />
      <canvas ref={regions} />
      <canvas ref={tracks} />
    </div>
    <div className={styles.stats}>
      <button type="button" ref={counter} className={styles.counter} hidden disabled={!onDetails}
        aria-label={name + "客流详情"} aria-describedby={description} aria-haspopup="dialog" title="查看客流详情" onClick={onDetails}>
        <UsersRound size={14} strokeWidth={1.75} aria-hidden />
        <span id={description} ref={badge} />
      </button>
      <span ref={status} className={styles.notice} />
    </div>
  </div>;
}
