/** 机位叠层。WebRTC 只读呈现时钟，结果绘制不经过 React 视频墙的渲染周期。 */
import { useEffect, useRef, type RefObject } from "react";
import type { AnalysisItem, AnalysisRule } from "@/domain/monitor-analytics";
import { PresentationClock } from "./analysis-clock";
import { paintBoxes, paintHeat, paintRules, resizeLayer } from "./analysis-drawing";
import type { AnalysisFeed, AnalysisUpdate, Layers } from "./analysis-feed";
import { fitPicture } from "./analysis-geometry";
import styles from "./camera-player.module.css";

/** 播放器只传递当前媒体元素与来源，不接收叠层状态。 */
interface OverlayProps {
  video: RefObject<HTMLVideoElement | null>;
  feed: AnalysisFeed;
  layers: Layers;
  id: string;
  sourceId: string;
  quality: AnalysisRule["quality"];
}

/** 数字和热力按最近一次有效观测更新，动态框严格按当前帧与检测帧的 RTP 差更新。 */
export function AnalysisOverlay({ video, feed, layers, id, sourceId, quality }: OverlayProps) {
  const picture = useRef<HTMLDivElement>(null);
  const regions = useRef<HTMLCanvasElement>(null);
  const tracks = useRef<HTMLCanvasElement>(null);
  const heatmap = useRef<HTMLCanvasElement>(null);
  const badge = useRef<HTMLSpanElement>(null);
  const status = useRef<HTMLSpanElement>(null);

  useEffect(/** 生命周期限于当前播放器与当前显示选项。 */ () => {
    const player = video.current!, rect = picture.current!;
    const rules = regions.current!, boxes = tracks.current!, heat = heatmap.current!;
    const counts = badge.current!, note = status.current!;
    const timed = typeof player.requestVideoFrameCallback === "function";
    let clock = new PresentationClock();
    let active: AnalysisRule | undefined, current: AnalysisItem | undefined, painted: AnalysisItem | undefined;
    let shown: number | undefined, frame: number | undefined;
    let last = 0, limit = 500, expiration = 0, timeout = 0;
    let connected = true, compact = false, lastHeat = 0, marked = "";
    let alignedAt = performance.now(), outOfSync = false;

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
      if (sample) alignedAt = now;
      const delayed = now - alignedAt > 1200;
      if (delayed !== outOfSync) {
        outOfSync = delayed;
        details();
      }
      if (sample?.item === painted) return;
      erase();
      if (!sample) return;
      paintBoxes(boxes, sample.item.boxes);
      painted = sample.item;
      expiration = window.setTimeout(erase, sample.until - now);
    }

    /** 仅对当前画幅绘制标定与人数，主子流可能裁切不同，不跨码流映射。 */
    function mark(): void {
      rules.hidden = rect.hidden || !layers.regions || !active || active.quality !== quality;
      if (rules.hidden || !active) return;
      const summary = layers.counts ? current?.summary : undefined;
      const labels = JSON.stringify(summary?.zones ?? []);
      if (marked !== labels) {
        paintRules(rules, active, summary);
        marked = labels;
      }
    }

    /** 播放器换比例、全屏、分屏、切换显示器后重算黑边。 */
    function resize(): void {
      const area = fitPicture(player.clientWidth, player.clientHeight, player.videoWidth, player.videoHeight);
      compact = (area?.width ?? player.clientWidth) < 260;
      rect.hidden = !area || active?.quality !== quality || !(layers.boxes || layers.regions || layers.heat !== "off");
      if (!area || rect.hidden) {
        boxes.width = rules.width = 1;
        return;
      }
      rect.style.left = area.left + "px";
      rect.style.top = area.top + "px";
      rect.style.width = area.width + "px";
      rect.style.height = area.height + "px";
      if (layers.regions) resizeLayer(rules, area.width, area.height);
      if (layers.boxes) resizeLayer(boxes, area.width, area.height);
      marked = "";
      mark();
      painted = undefined;
      align();
      details();
    }

    /** 断开、异常与过期立即撤下上一批人数和热力，避免把缺测解释成空场。 */
    function reset(message: string): void {
      window.clearTimeout(timeout);
      erase();
      clock.clear();
      heat.hidden = true;
      lastHeat = 0;
      alignedAt = performance.now();
      outOfSync = false;
      current = undefined;
      counts.textContent = "";
      note.textContent = message;
      mark();
    }

    /** 只在观测更新时写统计和热力；无 RTP 元数据时保留可信的静态汇总。 */
    function details(): void {
      if (!active || !current) return;
      const { summary, heat: grid } = current;
      const totals = !compact && active.door && summary ? " · 今日进 " + summary.entries + " 出 " + summary.exits : "";
      const same = quality === active.quality;
      const delayed = layers.boxes && (!timed || shown === undefined || outOfSync);
      const asOf = !compact && (!same || delayed) ?
        " · " + new Date(Date.now() - current.ageMs).toTimeString().slice(0, 8) : "";
      const text = layers.counts && summary ? (compact ? "" : "当前 ") + summary.current + " 人" + totals + asOf : "";
      if (counts.textContent !== text) counts.textContent = text;
      if (same && layers.heat !== "off" && grid && grid.validSeconds >= 60) {
        const now = performance.now();
        if (heat.hidden || now - lastHeat >= 1000) {
          paintHeat(heat, grid, layers.heat);
          lastHeat = now;
        }
        heat.hidden = false;
      } else heat.hidden = true;
      const reason = !same && (layers.boxes || layers.regions || layers.heat !== "off")
        ? "切到" + (active.quality === "main" ? "主" : "子") + "码流看叠层"
        : layers.boxes && (!timed || shown === undefined) ? "缺少帧时钟，已隐藏框"
        : delayed ? "帧未对齐，已隐藏框"
        : layers.heat !== "off" && heat.hidden ? grid ? "热力采集中 · 需 60 秒" : "暂无热力数据"
        : layers.counts && !summary ? "暂无人数数据" : current.reduced ? "分析已降至 2 FPS" : "";
      if (note.textContent !== reason) note.textContent = reason;
    }

    /** 对时使用浏览器实际提交的帧，不阻塞浏览器继续呈现视频。 */
    function present(now: number, metadata: VideoFrameCallbackMetadata): void {
      if (!connected || active?.quality !== quality) return;
      const hadClock = shown !== undefined;
      shown = metadata.rtpTimestamp;
      last = now;
      if (hadClock && shown === undefined) clock.clear();
      if (hadClock !== (shown !== undefined)) details();
      align();
      frame = player.requestVideoFrameCallback(present);
    }

    /** 权威配置、服务重启及旧版观测分别处理。重复快照不续期。 */
    function receive({ rule, item, error }: AnalysisUpdate): void {
      const previous = active;
      active = rule?.sourceId === sourceId ? rule : undefined;
      limit = active?.door ? 350 : 500;
      if (previous !== active) {
        reset("");
        resize();
        if (frame !== undefined) player.cancelVideoFrameCallback(frame);
        shown = undefined;
        frame = active?.quality === quality && layers.boxes && timed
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
        heat.hidden = true;
      }
      current = item;
      if (active.quality === quality && layers.boxes) align();
      else clock.clear();
      mark();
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
    resize();
    const unsubscribe = feed.subscribe(id, receive);
    return /** 仅取消当前格的订阅和绘制，不接触播放会话。 */ () => {
      connected = false;
      observer?.disconnect();
      unsubscribe();
      player.removeEventListener("resize", resize);
      player.removeEventListener("waiting", stall);
      player.removeEventListener("pause", stall);
      player.removeEventListener("emptied", stall);
      if (frame !== undefined) player.cancelVideoFrameCallback(frame);
      reset("");
    };
  }, [video, feed, layers, id, sourceId, quality]);

  return <>
    <div ref={picture} className={styles.picture} aria-hidden>
      <canvas ref={heatmap} width={34} height={20} hidden />
      <canvas ref={regions} />
      <canvas ref={tracks} />
    </div>
    <div className={styles.stats}><span ref={badge} /><span ref={status} /></div>
  </>;
}
