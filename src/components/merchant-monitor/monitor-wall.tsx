/** 门店监控的视频墙。仅挂载可见机位，布局按门店范围保存，临时放大和翻页不改变配置。 */
"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type DragEvent, type TouchEvent } from "react";
import {
  ArrowLeftRight, CameraOff, ChevronLeft, ChevronRight, Cctv, Expand, Fullscreen,
  Minimize, Minimize2, PanelLeftOpen, Plus, ScanLine, Settings2, Video, VideoOff, X,
} from "lucide-react";
import { MERCHANT_ROUTES } from "@/components/merchant-shell/navigation-items";
import { useUnsavedGuard } from "@/components/merchant-shell/use-unsaved-guard";
import { splitWallKey } from "@/domain/monitor";
import type { MonitorCamera, MonitorConfig, MonitorLayout, MonitorLayoutInput, MonitorSource } from "@/domain/monitor";
import type { AnalysisRule } from "@/domain/monitor-analytics";
import type { HeatState, ReportHeat } from "./analysis-overlay";
import { AnalysisEditor } from "./analysis-editor";
import { useAnalysisFeed, type AnalysisFeed, type Layers } from "./analysis-feed";
import { TrafficDetails } from "./traffic-details";
import type { MonitorTree } from "@/domain/monitor-tree";
import { MonitorHeader, MonitorHeading } from "./monitor-header";
import { CameraTree, TreeEditor } from "./camera-tree";
import { deviceLabel } from "./device-label";
import { CameraPlayer } from "./camera-player";
import { readLayoutDraft, storeLayoutDraft, type LayoutDraft } from "./layout-draft";
import styles from "./monitor-wall.module.css";

/** 父页持有已授权的本范围数据和保存动作。视频墙只编辑布局及机位顺序。 */
interface WallProps {
  draftKey: string;
  shopId?: string;
  unavailableShops?: string[];
  initialCamera?: string;
  initialEdit?: "tree" | "analytics";
  shops: { id: string; name: string }[];
  tree: MonitorTree;
  onSaveTree: (tree: MonitorTree) => Promise<void>;
  onConnections?: () => void;
  config: MonitorConfig;
  sources: MonitorSource[];
  paused?: boolean;
  onSave: (layout: MonitorLayoutInput) => Promise<boolean>;
  onLocked: (status?: number) => void;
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
  const page = Math.max(0, Math.min(requested, pages - 1));
  const start = fixed + page * perPage;
  const visible = cameras.slice(0, fixed).concat(cameras.slice(start, start + perPage));
  return { page, pages, visible };
}

/** 将机位定位到所属页。1+5 的固定画面可以在任意页选中。 */
function pageFor(index: number, layout: MonitorLayout, current: number) {
  if (layout === 6 && index === 0) return current;
  return layout === 6 ? Math.floor((index - 1) / 5) : Math.floor(index / layout);
}

/** 本地偏好只记录收起状态，窄屏抽屉每次独立打开。 */
function collapsed(shopId: string) {
  try { return localStorage.getItem("monitor.tree.closed." + shopId) === "true"; }
  catch { return false; }
}

/** 仅打开的面板跟随对应机位的计数卡片更新，视频墙本身不随检测频率刷新。 */
function CameraDetails({ camera, feed, onClose }: { camera: MonitorCamera; feed: AnalysisFeed; onClose: () => void }) {
  const watch = useCallback((changed: () => void) => feed.watch(camera.id, changed), [camera.id, feed]);
  const snapshot = useSyncExternalStore(watch, () => feed.presented(camera.id));
  return <TrafficDetails name={camera.name} {...snapshot} onClose={onClose} />;
}

/** 机位增删不打乱换位草稿。撤回的机位立即消失，新机位按清单次序追加。 */
function visibleOrder(current: string[], reordered?: string[]): string[] {
  if (!reordered) return current;
  const pending = new Set(current);
  const kept = reordered.filter(/** 保留仍属于本店的机位，并从待追加集合移除。 */ id => pending.delete(id));
  return kept.concat([...pending]);
}

/** 保留原配置作为撤销基础，仅在主动保存时向父页提交最新的全店通道顺序。 */
export function MonitorWall({ shopId, shops, config, sources, paused, tree, onSaveTree, onConnections, draftKey,
  onSave, onLocked, unavailableShops, initialCamera, initialEdit }: WallProps) {
  const root = useRef<HTMLElement>(null);
  const dragged = useRef<string | null>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const [draft, setDraft] = useState<LayoutDraft | null>(/** 仅在授权后的首次挂载恢复本范围布局。 */
    () => readLayoutDraft(draftKey, !shopId, config.version));
  const [restored, setRestored] = useState(Boolean(draft));
  const [requestedPage, setPage] = useState<number | undefined>(initialCamera ? undefined : 0);
  const [zoomId, setZoom] = useState<string | null>(null);
  const [focusId, setFocus] = useState<string | null>(initialCamera ?? null);
  const [managing, setManaging] = useState(!!shopId && initialEdit === "tree");
  const openSettings = useRef(!!shopId && initialEdit === "analytics");
  const [detailId, setDetail] = useState<string | null>(null);
  const [compact, setCompact] = useState(false);
  const scopeKey = shopId ?? ":all";
  const [closed, setClosed] = useState(() => collapsed(scopeKey));
  const [drawer, setDrawer] = useState(false);
  const [mobileDefault, setMobileDefault] = useState(() =>
    config.layout > 2 && (window.matchMedia?.("(max-width:660px)").matches ?? false));
  const [hint, setHint] = useState("");
  const hintTimer = useRef<number>(undefined);
  const tiles = useRef(new Map<string, HTMLDivElement>());
  const [swapId, setSwap] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [layers, setLayers] = useState<Layers>({ boxes: true, regions: true, counts: true, heat: "off" });
  const [heatStates, setHeatStates] = useState(new Map<string, HeatState>());
  const reportHeat = useCallback<ReportHeat>((id, state) => {
    setHeatStates(previous => {
      if (previous.get(id) === state) return previous;
      const next = new Map(previous);
      if (state) next.set(id, state);
      else next.delete(id);
      return next;
    });
  }, []);
  const [streams, setStreams] = useState(new Map<string, AnalysisRule["quality"]>());
  const [editing, setEditing] = useState<{ camera: MonitorCamera; video: HTMLVideoElement | null;
    quality: AnalysisRule["quality"]; hasSub: boolean }>();
  const treeOpen = compact ? drawer : !closed;
  const order = visibleOrder(config.order, draft?.order);
  const available = new Map(tree.devices.map(device => [device.id, device]));
  const shopNames = new Map(tree.groups.filter(g => g.parentId === null).map(g => [g.id, g.name]));
  function qualified(id: string, label: string) {
    return shopId ? label : shopNames.get(splitWallKey(id).shopId) + " · " + label;
  }
  const byId = new Map(config.cameras.map(camera => {
    const device = available.get(camera.id);
    return [camera.id, { ...camera, name: qualified(camera.id, device?.name ?? camera.name), enabled: camera.enabled && !!device && !device.hidden }];
  }));
  const cameras = order.map(id => byId.get(id)).filter((camera): camera is MonitorCamera => !!camera?.enabled);
  // 只剩一台时临时铺满，不把自动调整写入原来的分屏偏好。
  const multi = cameras.length > 1;
  const layout = multi ? draft?.layout ?? (mobileDefault && config.layout > 2 ? 2 : config.layout) : 1;
  const changed = multi && (draft?.layout !== undefined && layout !== config.layout || order.some((id, i) => id !== config.order[i]));
  const discardLayout = useCallback(/** 明确还原或确认离开后，即便立即卸载也不再恢复。 */ (): void => {
    storeLayoutDraft(draftKey, null);
    setDraft(null);
    setRestored(false);
  }, [draftKey]);
  // 仅剩单路或部分分店暂时无法读取时，不能据临时清单推断换位草稿已保存。
  const keepLayout = changed || !multi || !!unavailableShops?.length;
  // 保存回执丢失后重进页面，如果服务器已采用相同布局，后续轮询继续跟随服务器。
  if (draft && !keepLayout) setDraft(null);
  useEffect(/** 浏览器后退、前进和刷新可能不经过站内链接，编辑时即暂存。 */ () => {
    storeLayoutDraft(draftKey, keepLayout ? draft : null);
  }, [draftKey, draft, keepLayout]);
  useEffect(/** 同版恢复只短暂提示，跨版本继续显示已有的核对提示。 */ () => {
    if (!restored) return;
    const timer = window.setTimeout(/** 保留布局，收起通知。 */ () => setRestored(false), 3000);
    return /** 页面卸载时不再更新提示。 */ () => window.clearTimeout(timer);
  }, [restored]);
  const confirmLeave = useUnsavedGuard(saving ? "正在保存监控布局，离开后将无法确认保存结果。仍要离开吗？"
    : changed ? "监控布局尚未保存。放弃修改并离开吗？" : "", discardLayout);
  const zoomed = multi ? cameras.find(camera => camera.id === zoomId) : undefined;
  const size = zoomed ? 1 : layout;
  const initialPage = requestedPage ?? pageFor(Math.max(0, cameras.findIndex(c => c.id === initialCamera)), layout, 0);
  const { page, pages, visible } = visiblePage(cameras, size, zoomed ? cameras.indexOf(zoomed) : initialPage);
  const selected = visible.find(c => c.id === focusId) ?? visible[0];
  const selectedSource = sources.find(s => s.id === selected?.sourceId);
  const device = selected && available.get(selected.id);
  const caption = device && qualified(device.id, deviceLabel(device, tree.devices.indexOf(device)).label);
  const target = !shopId && selected ? splitWallKey(selected.id) : undefined;
  const single = target && MERCHANT_ROUTES.MONITOR + "?shop=" + encodeURIComponent(target.shopId)
    + "&camera=" + encodeURIComponent(target.id);
  const swapping = multi && !!swapId && !!byId.get(swapId)?.enabled;

  /** 标定期间维持抓图所用码流，避免其他终端切换分屏后将静帧画到另一种画幅上。 */
  function qualityOf(camera: MonitorCamera, source?: MonitorSource): AnalysisRule["quality"] {
    if (!source?.hasSub) return "main";
    if (editing?.camera.id === camera.id) return editing.quality;
    return streams.get(camera.id) ?? (size === 1 ? "main" : "sub");
  }
  const selectedQuality = selected ? qualityOf(selected, selectedSource) : "main";
  const visibleIds = visible.filter(/** 撤回的视频源不再订阅。 */ camera =>
    sources.some(/** 用机位当前绑定的源匹配。 */ source => source.id === camera.sourceId))
    .map(/** 订阅以机位编号为键。 */ camera => camera.id);
  const feed = useAnalysisFeed(shopId, paused ? [] : visibleIds, onLocked);
  const canHeat = visibleIds.some(id => heatStates.get(id) === "available" || heatStates.get(id) === "visible");
  const showLegend = layers.heat !== "off" && visibleIds.some(id => heatStates.get(id) === "visible");
  const hasMenu = !!selectedSource || multi || (!treeOpen && !!tree.devices.length);
  if (paused && fullscreen) setFullscreen(false);
  if (zoomId && !zoomed) setZoom(null);
  if (swapId && !swapping) setSwap(null);
  if (detailId && (paused || selected?.id !== detailId || !selectedSource)) setDetail(null);
  // 轮询撤回来源或暂停预览后，旧的标定静帧和编辑器不能在下次接入时重新出现。
  if (editing && (paused || !visibleIds.includes(editing.camera.id) ||
      sources.find(s => s.id === editing.camera.sourceId)?.hasSub !== editing.hasSub ||
      byId.get(editing.camera.id)?.sourceId !== editing.camera.sourceId)) setEditing(undefined);

  // 跨店跳转只在目标属于当前可见清单时打开对应机位。编辑器继续复用已挂载的视频。
  useEffect(() => {
    if (!openSettings.current || paused || !selected || !selectedSource || initialCamera !== selected.id) return;
    const camera = selected, hasSub = selectedSource.hasSub;
    const timer = window.setTimeout(() => {
      openSettings.current = false;
      setEditing({ camera, quality: selectedQuality, hasSub,
        video: tiles.current.get(camera.id)?.querySelector("video") ?? null });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [selected, initialCamera, paused, selectedSource, selectedQuality]);

  // 同一视口下工作台侧栏的显隐也会改变墙宽，以实际内容区决定是否使用抽屉。
  useEffect(() => {
    const wall = root.current;
    if (!wall || paused || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const narrow = entry.contentRect.width <= 820;
      setCompact(narrow);
      if (!narrow) setDrawer(false);
    });
    observer.observe(wall);
    return () => observer.disconnect();
  }, [paused]);

  useEffect(() => () => window.clearTimeout(hintTimer.current), []);

  function toggleTree(): void {
    if (compact) { setDrawer(!drawer); return; }
    setClosed(!closed);
    try { localStorage.setItem("monitor.tree.closed." + scopeKey, String(!closed)); }
    catch { /* 禁用本地存储时本次打开仍然有效。 */ }
  }

  useEffect(() => {
    /** 浏览器可通过 Esc 或系统手势退出全屏，保留原机位顺序与分页。 */
    function sync(): void {
      setFullscreen(!!root.current && document.fullscreenElement === root.current);
    }
    /** 优先关闭换位或放大视图。浏览器原生全屏中的 Esc 由系统处理。 */
    function escape(event: KeyboardEvent): void {
      if (event.defaultPrevented || event.key !== "Escape" || document.fullscreenElement || document.querySelector("dialog[open]")) return;
      if (drawer) setDrawer(false);
      else if (swapping) setSwap(null);
      else if (zoomed) setZoom(null);
      else setFullscreen(false);
    }
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("keydown", escape);
    };
  }, [drawer, swapping, zoomed]);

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

  /** 切换分屏跟随当前选择，撤销时回到原始首页。 */
  function resetView(target?: MonitorLayout): void {
    const index = selected ? cameras.indexOf(selected) : 0;
    setPage(target ? pageFor(index, target, layout === target ? page : 0) : 0);
    setFocus(target ? selected?.id ?? null : null);
    setMobileDefault(false);
    setZoom(null);
    setSwap(null);
    setStreams(new Map());
    setError("");
  }

  /** 未改动的字段跟随服务端更新，手动还原全部修改时清除草稿。 */
  function adjust(nextLayout: MonitorLayout, nextOrder: string[]): void {
    setRestored(false);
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
    const index = cameras.findIndex(camera => camera.id === to);
    if (index < 0) return;
    const next = order.map(id => id === from ? to : id === to ? from : id);
    adjust(draft?.layout ?? config.layout, next);
    setFocus(from);
    setPage(pageFor(index, layout, page));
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
      if (await onSave({ version: config.version, layout: draft?.layout ?? config.layout, order })) discardLayout();
      else setError("布局未保存，请重试。");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "布局保存失败，请重试。");
    } finally {
      setSaving(false);
    }
  }

  /** 单路翻页时只切换放大对象，关闭放大后还原原先的分屏页。 */
  function navigate(index: number): void {
    if (zoomed) {
      setZoom(cameras[index].id);
      setFocus(cameras[index].id);
    } else {
      setPage(index);
      // 1+5 的首路固定，翻页时选中当页第一台变化的机位。
      const first = layout === 6 ? 1 + index * 5 : index * layout;
      setFocus(cameras[first]?.id ?? null);
    }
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

  /** 树、画格和键盘共用选择动作。定位已在墙上的机位只切换高亮。 */
  function select(id: string): void {
    if (compact) setDrawer(false);
    if (swapping) { exchange(swapId, id); return; }
    const index = cameras.findIndex(camera => camera.id === id);
    if (index < 0) return;
    if (zoomed) setZoom(id);
    else if (!visible.some(camera => camera.id === id)) setPage(pageFor(index, layout, page));
    setFocus(id);
    if (compact || fullscreen) {
      window.clearTimeout(hintTimer.current);
      setHint(cameras[index].name);
      hintTimer.current = window.setTimeout(() => setHint(""), 1600);
    }
  }

  function magnify(id: string): void {
    if (layout === 1 || swapping) return;
    setFocus(id);
    setZoom(zoomed ? null : id);
  }

  function manage(): void {
    setDrawer(false);
    setSwap(null);
    setManaging(true);
  }

  function inspect(id: string): void {
    setFocus(id);
    setDetail(id);
  }

  if (paused) return <MonitorHeading shops={shops} shopId={shopId} confirmLeave={confirmLeave} />;
  const notice = swapping ? "请选择另一个画面或机位" :
    changed && draft?.version !== config.version ? "其他终端更新了布局，请核对后保存或还原" :
    changed && restored ? "已恢复未保存的布局" : "";
  return <>
    <MonitorHeader shops={shops} shopId={shopId} confirmLeave={confirmLeave} heat={layers.heat}
      onHeat={/** 仅切换可视图层。 */ heat => setLayers({ ...layers, heat })}
      compact={compact} treeOpen={treeOpen} onToggleTree={toggleTree} saving={saving} changed={changed} onSave={commit}
      onReset={/** 仅还原当前范围的布局。 */ () => { resetView(); discardLayout(); }} canHeat={canHeat} hasMenu={hasMenu}>
      {selected && <>
        <strong title={caption}>{caption}</strong>
        {layout !== 1 && !swapping && <button type="button" onClick={() => magnify(selected.id)}>
          {zoomed ? <Minimize2 /> : <Expand />}{zoomed ? "缩小画面" : "放大画面"}
        </button>}
        {single && !swapping && <Link prefetch={false} href={single + "&edit=analytics"}><ScanLine />前往门店设置客流</Link>}
        {single && !treeOpen && <Link prefetch={false} href={single + "&edit=tree"}><Settings2 />前往门店管理设备</Link>}
        {shopId && selectedSource && !swapping && <button type="button" aria-haspopup="dialog" onClick={() => setEditing({
          camera: selected, quality: selectedQuality, hasSub: selectedSource.hasSub,
          video: tiles.current.get(selected.id)?.querySelector("video") ?? null,
        })}><ScanLine />客流设置</button>}
        {selectedSource?.hasSub && <button type="button" onClick={() => setStreams(
          new Map(streams).set(selected.id, selectedQuality === "main" ? "sub" : "main"))}>
          <Video />{heatStates.get(selected.id) === "other" ? "切换到分析画面" : selectedQuality === "main" ? "切换到流畅画面" : "切换到高清画面"}
        </button>}
        {!zoomed && cameras.length > 1 && <button type="button" disabled={saving}
          onClick={() => setSwap(swapping ? null : selected.id)}>
          <ArrowLeftRight />{swapping ? "取消换位" : "交换画面"}
        </button>}
      </>}
      {shopId && !treeOpen && !!tree.devices.length && <button type="button" aria-haspopup="dialog" onClick={manage}><Settings2 />设备管理</button>}
    </MonitorHeader>
    <section ref={root} aria-label="实时监控" className={styles.wall} data-full={fullscreen}>
      <div className={styles.body}>
        {compact && treeOpen && <button type="button" aria-label="关闭机位列表" className={styles.scrim} onClick={toggleTree} />}
        <CameraTree tree={tree} open={treeOpen && !fullscreen} selectedId={selected?.id ?? null}
          visibleIds={visible.map(c => c.id)} onClose={toggleTree} onManage={shopId ? manage : undefined} onSelect={select} unavailableShops={unavailableShops} />
        <div className={styles.workspace} inert={compact && drawer && !fullscreen}>
          <div className={styles.stage}>
            {!!cameras.length ? <div className={styles.grid} data-layout={size}
              onTouchStart={startSwipe} onTouchEnd={finishSwipe}>
              {visible.map(camera => {
                const source = sources.find(item => item.id === camera.sourceId);
                const playback = shopId ? { shopId, camera } : { shopId: splitWallKey(camera.id).shopId,
                  camera: { ...camera, id: splitWallKey(camera.id).id, sourceId: splitWallKey(camera.sourceId).id } };
                const quality = qualityOf(camera, source);
                const movable = size !== 1 && cameras.length > 1 && !swapping && !saving;
                const active = selected?.id === camera.id;
                return <div key={camera.id} className={styles.tile} data-selected={active && size !== 1}
                  ref={node => { if (node) tiles.current.set(camera.id, node); else tiles.current.delete(camera.id); }}
                  role="group" aria-label={camera.name} draggable={movable}
                  onDragStart={event => {
                    if (!movable) return;
                    dragged.current = camera.id;
                    event.dataTransfer.setData("text/plain", camera.name);
                    event.dataTransfer.effectAllowed = "move";
                  }}
                  onDragEnd={() => { dragged.current = null; }}
                  onDragOver={event => { if (dragged.current) event.preventDefault(); }}
                  onDrop={event => drop(event, camera.id)}>
                  {source
                    ? <CameraPlayer {...playback} onLocked={onLocked} quality={quality}
                        analysis={{ feed, layers, wallId: camera.id, onHeatState: reportHeat, onDetails: swapping ? undefined : () => inspect(camera.id) }} />
                    : <span className={styles.unavailable}><CameraOff size={22} />等待摄像头接入</span>}
                  <button className={styles.target} type="button" aria-pressed={active}
                    aria-label={"选择" + camera.name + (swapping ? "换位" : "画面")}
                    title={camera.name + (layout !== 1 ? zoomed ? " · 双击返回分屏" : " · 双击放大" : "")}
                    onClick={() => select(camera.id)} onDoubleClick={() => magnify(camera.id)}>
                    {swapping && <span><ArrowLeftRight size={18} />{swapId === camera.id ? "已选中" : "换位"}</span>}
                  </button>
                </div>;
              })}
              {Array.from({ length: size - visible.length }, (_, index) =>
                <div key={":slot:" + index} className={styles.slot} aria-hidden><VideoOff size={17} />空闲</div>)}
            </div> : <div className={styles.empty}>
              <Cctv size={32} />
              <h2>{tree.devices.length ? "所有机位均已隐藏" : "等待摄像头接入"}</h2>
              {!tree.devices.length && shopId && onConnections &&
                <button className="b-button-primary" type="button" aria-haspopup="dialog" onClick={onConnections}>
                  <Plus size={16} aria-hidden />{config.cameras.length ? "管理视频接入" : "添加设备"}
                </button>}
              {!tree.devices.length && !shopId && <p>选择单个门店后可添加设备。</p>}
              {!!tree.devices.length && (shopId
                ? <button className="b-button-secondary" type="button" aria-haspopup="dialog" onClick={manage}>
                  <Settings2 size={16} aria-hidden="true" />管理隐藏机位
                </button>
                : <p>选择单个门店后可管理隐藏机位。</p>)}
            </div>}
            {error ? <div className={styles.alert} role="alert">{error}
              <button type="button" aria-label="关闭提示" onClick={() => setError("")}><X size={16} /></button>
            </div> : (notice || hint) && <div className={styles.toast} role="status">{notice || hint}
              {swapping && <button type="button" aria-label="取消换位" onClick={() => setSwap(null)}><X size={16} /></button>}
            </div>}
            {showLegend && <div className={styles.legend}>
              {layers.heat === "daily" ? "今日停留" : layers.heat === "dwell" ? "近 5 分钟停留" : "近 5 分钟经过"}　低<i />高
            </div>}
          </div>
          <footer className={styles.footer}>
            {!treeOpen && !compact && !fullscreen && <button type="button" aria-label="展开设备树" title="展开设备树" onClick={toggleTree}>
              <PanelLeftOpen />
            </button>}
            {selected && <span className={styles.current}><Cctv /><span title={caption}>{caption}</span></span>}
            {zoomed && <button type="button" aria-label="返回分屏" onClick={() => setZoom(null)}><Minimize2 /><span>返回分屏</span></button>}
            <div className={styles.spacer} />
            {pages > 1 && <div className={styles.pager}>
              <button type="button" aria-label="上一页" disabled={page === 0} onClick={() => navigate(page - 1)}>
                <ChevronLeft />
              </button>
              <span>{page + 1} / {pages}</span>
              <button type="button" aria-label="下一页" disabled={page === pages - 1} onClick={() => navigate(page + 1)}>
                <ChevronRight />
              </button>
            </div>}
            {multi && <div className={styles.layouts} role="group" aria-label="分屏布局">
              {layouts.map(({ size: count, label }) =>
                <button key={count} type="button" title={label} aria-label={label} aria-pressed={size === count}
                  disabled={saving} onClick={() => { resetView(count); adjust(count, order); }}>
                  <i className={styles.symbol} data-layout={count} aria-hidden="true">
                    {Array.from({ length: count }, (_, i) => <i key={i} />)}
                  </i>
                  <span>{count === 6 ? "1+5" : label}</span>
                </button>)}
            </div>}
            {(selected || fullscreen) && <button type="button" className={styles.expand} aria-label={fullscreen ? "退出全屏" : "全屏"}
              onClick={toggleFull}>
              {fullscreen ? <Minimize /> : <Fullscreen />}
              <span>{fullscreen ? "退出全屏" : "全屏"}</span>
            </button>}
          </footer>
        </div>
      </div>
      {detailId && selected && <CameraDetails camera={selected} feed={feed} onClose={() => setDetail(null)} />}
    </section>
    {shopId && managing && <TreeEditor tree={tree} onSave={onSaveTree} onClose={() => setManaging(false)}
      onConnections={onConnections && (/** 离开展示设置后再打开单店视频接入，不叠加两层模态框。 */ (): void => {
        setManaging(false);
        onConnections();
      })} />}
    {shopId && editing && <AnalysisEditor shopId={shopId} {...editing} onLocked={onLocked} onMatchPreview={quality => {
      setStreams(new Map(streams).set(editing.camera.id, quality));
      setEditing({ ...editing, quality });
    }} onClose={saved => {
      if (saved) feed.configure(saved);
      setEditing(undefined);
    }} />}
  </>;
}
