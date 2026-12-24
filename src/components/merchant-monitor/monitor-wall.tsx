/** 门店监控的视频墙。仅挂载可见机位，布局按门店保存，临时放大和翻页不改变配置。 */
"use client";

import { useEffect, useRef, useState, type DragEvent, type TouchEvent } from "react";
import {
  ArrowLeftRight, CameraOff, ChevronLeft, ChevronRight, Cctv, Expand, Fullscreen,
  Minimize, Minimize2, Save, ScanLine, Undo2, X,
} from "lucide-react";
import type { MonitorCamera, MonitorConfig, MonitorLayout, MonitorLayoutInput, MonitorSource } from "@/domain/monitor";
import type { AnalysisRule } from "@/domain/monitor-analytics";
import { AnalysisEditor } from "./analysis-editor";
import { useAnalysisFeed, type Layers } from "./analysis-feed";
import { CameraPlayer } from "./camera-player";
import styles from "./monitor-wall.module.css";

/** 父页持有已授权的单店数据和保存动作。视频墙只编辑布局及机位顺序。 */
interface WallProps {
  shopId: string;
  config: MonitorConfig;
  sources: MonitorSource[];
  paused?: boolean;
  onSave: (layout: MonitorLayoutInput) => Promise<boolean>;
  onLocked: () => void;
}

/** 各分屏对应实际可见通道数，六路布局的第一个机位占两行两列。 */
const layouts: { size: MonitorLayout; label: string }[] = [
  { size: 1, label: "单路" },
  { size: 2, label: "双路" },
  { size: 4, label: "四宫格" },
  { size: 6, label: "1 大 5 小" },
  { size: 9, label: "九宫格" },
];

/** 计算当前页，主画面模式下始终固定首个机位。 */
function visiblePage(cameras: MonitorCamera[], size: MonitorLayout, requested: number) {
  const fixed = size === 6 ? 1 : 0;
  const perPage = size - fixed;
  const pages = Math.max(1, Math.ceil((cameras.length - fixed) / perPage));
  const page = Math.min(requested, pages - 1);
  const start = fixed + page * perPage;
  const visible = cameras.slice(0, fixed).concat(cameras.slice(start, start + perPage));
  return { page, pages, visible };
}

/** 保留用户主动修改的字段，其余字段跟随边缘清单和已保存的布局。 */
type Draft = Pick<MonitorLayoutInput, "version"> & Partial<Pick<MonitorLayoutInput, "layout" | "order">>;

/** 机位增删不打乱换位草稿。撤回的机位立即消失，新机位按清单次序追加。 */
function visibleOrder(current: string[], reordered?: string[]): string[] {
  if (!reordered) return current;
  const pending = new Set(current);
  const kept = reordered.filter(/** 保留仍属于本店的机位，并从待追加集合移除。 */ id => pending.delete(id));
  return kept.concat([...pending]);
}

/** 保留原配置作为撤销基础，仅在主动保存时向父页提交最新的全店通道顺序。 */
export function MonitorWall({ shopId, config, sources, paused, onSave, onLocked }: WallProps) {
  const root = useRef<HTMLElement>(null);
  const dragged = useRef<string | null>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [requestedPage, setPage] = useState(0);
  const [zoomId, setZoom] = useState<string | null>(null);
  // null 为正常巡看，空字符串为进入换位后等待选择第一个画面。
  const [swapId, setSwap] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [layers, setLayers] = useState<Layers>({ boxes: true, regions: true, counts: true, heat: "off" });
  const [streams, setStreams] = useState(new Map<string, AnalysisRule["quality"]>());
  const [editing, setEditing] = useState<{ camera: MonitorCamera; video: HTMLVideoElement | null;
    quality: AnalysisRule["quality"]; hasSub: boolean }>();
  const layout = draft?.layout ?? config.layout;
  const order = visibleOrder(config.order, draft?.order);
  const changed = layout !== config.layout || order.some((id, i) => id !== config.order[i]);
  const byId = new Map(config.cameras.map(camera => [camera.id, camera]));
  const cameras = order.map(id => byId.get(id)).filter((camera): camera is MonitorCamera => !!camera?.enabled);
  const zoomed = cameras.find(camera => camera.id === zoomId);
  const size = zoomed ? 1 : layout;
  const { page, pages, visible } = visiblePage(cameras, size, zoomed ? cameras.indexOf(zoomed) : requestedPage);
  const swapping = swapId !== null;
  const show = layers.boxes || layers.regions || layers.counts || layers.heat !== "off";
  const visibleIds = visible.filter(/** 撤回的视频源不再订阅。 */ camera =>
    sources.some(/** 用机位当前绑定的源匹配。 */ source => source.id === camera.sourceId))
    .map(/** 订阅以机位编号为键。 */ camera => camera.id);
  const feed = useAnalysisFeed(shopId, show && !paused ? visibleIds : []);
  // 轮询撤回来源或暂停预览后，旧的标定静帧和编辑器不能在下次接入时重新出现。
  if (editing && (paused || !visibleIds.includes(editing.camera.id) ||
      byId.get(editing.camera.id)?.sourceId !== editing.camera.sourceId)) setEditing(undefined);

  useEffect(() => {
    /** 浏览器可通过 Esc 或系统手势退出全屏，保留原机位顺序与分页。 */
    function sync(): void {
      setFullscreen(document.fullscreenElement === root.current);
    }
    /** 优先关闭换位或放大视图。浏览器原生全屏中的 Esc 由系统处理。 */
    function escape(event: KeyboardEvent): void {
      if (event.key !== "Escape" || document.fullscreenElement || document.querySelector("dialog[open]")) return;
      if (swapping) setSwap(null);
      else if (zoomed) setZoom(null);
      else setFullscreen(false);
    }
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("keydown", escape);
    };
  }, [swapping, zoomed]);

  /** 请求原生全屏；浏览器不支持时保留同一播放器，在视口内铺满。 */
  async function toggleFull(): Promise<void> {
    const wall = root.current;
    if (!wall) return;
    try {
      if (document.fullscreenElement === wall) await document.exitFullscreen();
      else if (fullscreen || !document.fullscreenEnabled) setFullscreen(!fullscreen);
      else await wall.requestFullscreen();
    } catch {
      setError("无法切换全屏，请检查浏览器权限。");
    }
  }

  /** 切换分屏后从首页开始，临时放大不覆盖可保存的布局。 */
  function resetView(): void {
    setPage(0);
    setZoom(null);
    setSwap(null);
    setStreams(new Map());
    setError("");
  }

  /** 未改动的字段跟随服务端更新，手动还原全部修改时清除草稿。 */
  function adjust(nextLayout: MonitorLayout, nextOrder: string[]): void {
    const reordered = nextOrder.some(/** 对比当前清单中的对应槽位。 */ (id, i) => id !== config.order[i]);
    setDraft(nextLayout === config.layout && !reordered ? null : {
      version: config.version,
      layout: nextLayout === config.layout ? undefined : nextLayout,
      order: reordered ? nextOrder : undefined,
    });
  }

  /** 在全店顺序中精确交换两个机位，保留已停用机位的位置。 */
  function exchange(from: string | null, to: string): void {
    if (saving || !from || !cameras.some(camera => camera.id === from)) return;
    const next = order.map(id => id === from ? to : id === to ? from : id);
    adjust(layout, next);
    setSwap(null);
    setError("");
  }

  /** 只接受本视频墙内部的拖动，忽略其他网页和系统传入的内容。 */
  function drop(event: DragEvent, target: string): void {
    event.preventDefault();
    exchange(dragged.current, target);
    dragged.current = null;
  }

  /** 保存失败时保留草稿，便于检查或撤销。 */
  async function commit(): Promise<void> {
    setSaving(true);
    setError("");
    try {
      if (await onSave({ version: config.version, layout, order })) setDraft(null);
      else setError("布局未保存，请重试。");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "布局保存失败，请重试。");
    } finally {
      setSaving(false);
    }
  }

  /** 单路翻页时只切换放大对象，关闭放大后还原原先的分屏页。 */
  function navigate(index: number): void {
    if (zoomed) setZoom(cameras[index].id);
    else setPage(index);
  }

  /** 只跟踪单指的横向翻页，保留纵向滚动和多指缩放。 */
  function startSwipe(event: TouchEvent): void {
    const point = event.touches[0];
    touch.current = event.touches.length === 1 ? { x: point.clientX, y: point.clientY } : null;
  }

  /** 滑动距离超过阈值且有相邻页时换页，放大模式下只切换当前机位。 */
  function finishSwipe(event: TouchEvent): void {
    const start = touch.current;
    touch.current = null;
    if (!start || pages < 2) return;
    const point = event.changedTouches[0];
    const delta = point.clientX - start.x;
    if (Math.abs(delta) < 48 || Math.abs(delta) < Math.abs(point.clientY - start.y) * 2) return;
    const target = page + (delta < 0 ? 1 : -1);
    if (target >= 0 && target < pages) navigate(target);
  }

  if (paused) return null;
  if (!cameras.length) return <section className={styles.empty} role="status">
    <Cctv size={32} aria-hidden="true" />
    <h2>等待视频源接入</h2>
    <p>本店视频源接入后，画面会自动显示。</p>
  </section>;

  return <section ref={root} aria-label="实时监控" className={styles.wall} data-full={fullscreen}>
    <div className={styles.toolbar}>
      <span className={styles.sources}><Cctv size={16} aria-hidden />共 {cameras.length} 路画面</span>
      <div className={styles.layouts} role="group" aria-label="分屏布局">
        {layouts.map(({ size: count, label }) =>
          <button key={count} type="button" title={label} aria-label={label} aria-pressed={size === count}
            disabled={saving} onClick={() => {
              resetView();
              adjust(count, order);
            }}>
            <span className={styles.symbol} data-layout={count} aria-hidden="true">
              {Array.from({ length: count }, (_, i) => <i key={i} />)}
            </span>
            <span>{count === 6 ? "1+5" : label}</span>
          </button>)}
      </div>
      <div className={styles.actions}>
        {changed && <button type="button" title="还原布局" aria-label="还原布局" disabled={saving}
          onClick={() => { resetView(); setDraft(null); }}><Undo2 size={16} /></button>}
        <button type="button" className={styles.save} disabled={saving || !changed} onClick={commit}>
          <Save size={16} />{saving ? "保存中" : "保存布局"}
        </button>
      </div>
    </div>
    <div className={styles.layers} role="group" aria-label="客流叠层">
      <span>客流显示</span>
      <button type="button" aria-pressed={layers.boxes}
        onClick={/** 只切换动态绘制。 */ () => setLayers({ ...layers, boxes: !layers.boxes })}>检测框</button>
      <button type="button" aria-pressed={layers.regions}
        onClick={/** 标线与区域可以独立关闭。 */ () => setLayers({ ...layers, regions: !layers.regions })}>区域</button>
      <button type="button" aria-pressed={layers.counts}
        onClick={/** 隐藏实时汇总和区域标注人数。 */ () => setLayers({ ...layers, counts: !layers.counts })}>人数</button>
      <select aria-label="热力图" value={layers.heat}
        onChange={/** 热力采用最近五分钟的采集窗口。 */ event => {
          const heat = event.target.value;
          if (heat === "off" || heat === "dwell" || heat === "passages") setLayers({ ...layers, heat });
        }}>
        <option value="off">关闭热力</option>
        <option value="dwell">停留热力</option>
        <option value="passages">经过热力</option>
      </select>
      {layers.heat !== "off" ? <small>近 5 分钟　低<i />高</small>
        : <small>点击画面上的 <ScanLine size={14} aria-hidden /> 设置客流分析</small>}
    </div>
    {error && <p className={styles.error} role="alert">{error}</p>}
    <div className={styles.stage}>
      <div className={styles.grid} data-layout={size} onTouchStart={startSwipe} onTouchEnd={finishSwipe}>
        {visible.map(camera => {
          const source = sources.find(item => item.id === camera.sourceId);
          const quality = source?.hasSub ? streams.get(camera.id) ?? (size === 1 ? "main" : "sub") : "main";
          const other = quality === "main" ? "sub" : "main";
          const switchLabel = camera.name + "切换至" + (other === "main" ? "主" : "子") + "码流";
          const movable = size !== 1 && cameras.length > 1 && !swapping && !saving;
          const zoomLabel = zoomed ? `缩小${camera.name}` : `放大${camera.name}`;
          const number = config.cameras.indexOf(camera) + 1;
          /** 双击和可见按钮共用同一临时放大动作。 */
          function toggleZoom(): void {
            setZoom(zoomed ? null : camera.id);
          }
          return <div key={camera.id} className={styles.tile} role="group" aria-label={camera.name}
            draggable={movable} data-swapping={swapId === camera.id}
            onDragStart={event => {
              if (!movable) return;
              dragged.current = camera.id;
              event.dataTransfer.setData("text/plain", camera.name);
              event.dataTransfer.effectAllowed = "move";
            }}
            onDragEnd={() => { dragged.current = null; }}
            onDragOver={event => { if (dragged.current) event.preventDefault(); }}
            onDrop={event => drop(event, camera.id)}
            onDoubleClick={event => {
              if (layout !== 1 && !swapping && !(event.target instanceof Element && event.target.closest("button"))) toggleZoom();
            }}>
            {source
              ? <CameraPlayer shopId={shopId} camera={camera} onLocked={onLocked} quality={quality}
                  analysis={show ? { feed, layers } : undefined} />
              : <span className={styles.unavailable}><CameraOff size={22} />等待视频源接入</span>}
            <div className={styles.caption}>
              <span title={camera.name}><b>{String(number).padStart(2, "0")}</b>{camera.name}</span>
              {source?.hasSub && !swapping && <button type="button" title={switchLabel} aria-label={switchLabel}
                className={styles.stream} onClick={/** 人工切换预览码流，不修改检测码流。 */ () =>
                  setStreams(new Map(streams).set(camera.id, other))}>{quality === "main" ? "主" : "子"}</button>}
              {source && !swapping && <button type="button" title="客流设置" aria-label={camera.name + "客流设置"}
                onClick={/** 从已授权的当前媒体获取标定静帧。 */ event => setEditing({
                  camera, quality, hasSub: source.hasSub, video: event.currentTarget.closest('[role="group"]')?.querySelector("video") ?? null,
                })}><ScanLine size={16} /></button>}
              {layout !== 1 && !swapping && <button type="button" aria-label={zoomLabel} title={zoomLabel}
                onClick={toggleZoom}>{zoomed ? <Minimize2 size={16} /> : <Expand size={16} />}</button>}
            </div>
            {swapping && <button className={styles.target} type="button" aria-label={`选择${camera.name}换位`}
              onClick={() => swapId ? exchange(swapId, camera.id) : setSwap(camera.id)}>
              <ArrowLeftRight size={20} />{swapId === camera.id ? "已选中" : "换位"}
            </button>}
          </div>;
        })}
        {Array.from({ length: size - visible.length }, (_, index) =>
          <div key={`slot:${index}`} className={styles.slot} aria-hidden>空闲</div>)}
      </div>
    </div>
    <footer className={styles.footer}>
      {zoomed && <button type="button" onClick={() => setZoom(null)}><Minimize2 size={16} />返回分屏</button>}
      {!zoomed && cameras.length > 1 && <button type="button" disabled={saving}
        aria-pressed={swapping} onClick={() => setSwap(swapping ? null : "")}>
        {swapping ? <X size={16} /> : <ArrowLeftRight size={16} />}{swapping ? "取消" : "换位"}
      </button>}
      <span className={styles.note} role="status">
        {swapping ? (swapId ? "再选择一个画面交换位置" : "请选择要移动的画面")
          : changed && draft?.version !== config.version ? "其他终端更新了布局，请核对后保存或还原"
          : changed ? "布局尚未保存" : size !== 1 ? "双击画面放大" : "单路预览"}
      </span>
      {pages > 1 && <div className={styles.pager}>
        <button type="button" aria-label="上一页" disabled={page === 0} onClick={() => navigate(page - 1)}>
          <ChevronLeft size={17} />
        </button>
        <span>{page + 1} / {pages}</span>
        <button type="button" aria-label="下一页" disabled={page === pages - 1} onClick={() => navigate(page + 1)}>
          <ChevronRight size={17} />
        </button>
      </div>}
      <button type="button" className={styles.expand} aria-label={fullscreen ? "退出全屏" : "全屏"}
        onClick={toggleFull}>
        {fullscreen ? <Minimize size={17} /> : <Fullscreen size={17} />}
        <span>{fullscreen ? "退出全屏" : "全屏"}</span>
      </button>
    </footer>
    {editing && <AnalysisEditor shopId={shopId} {...editing}
      onClose={/** 保存成功时立即撤下旧规则的叠层。 */ saved => {
        if (saved && show) feed.configure(saved);
        setEditing(undefined);
      }} />}
  </section>;
}
