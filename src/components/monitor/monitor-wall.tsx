/**
 * 商家端单店监控。设备授权由服务端决定，桌面切换分屏时在播放额度内保留已建立的媒体。
 * 设备名称和分组仅供用户查找，切换布局与临时放大均以稳定通道标识定位。
 */
"use client";

import {
  CameraOff, Cctv, ChevronLeft, ChevronRight, Expand, Flame,
  Maximize, Minimize, PanelLeftClose, PanelLeftOpen, PenLine, Pin, Play, Plus, RefreshCw,
  Settings2, Shrink, Video,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type DragEvent, type JSX } from "react";
import type { MonitorShop } from "./monitor-gate";
import { MonitorActions, MonitorHeader, type InlineTask } from "./monitor-header";
import type { DraftTarget } from "./rule-layer";
import { orderedSlots, playingIds, PREVIEW_LIMIT, rememberedLayout, saveLayout, swapSlots, type Layout } from "./monitor-layout";
import type { HeatMetric, MonitorChannel } from "@/domain/monitor";
import { DeviceManager } from "./device-manager";
import { deviceStatus } from "./device-status";
import { compactQuery, PreviewContext } from "./preview-activity";
import { LiveControlProvider } from "./live-control";
import { MonitorPlayer } from "./monitor-player";
import styles from "./monitor-wall.module.css";

const InlineCalibration = dynamic(
  /** 普通监控用户无需加载绘图工具与复核表单。 */
  async () => (await import("./inline-calibration")).InlineCalibration,
  { loading: /** 加载期间旧的媒体容器已卸载。 */ () => <p role="status">正在打开客流标定…</p> },
);

/** 单店会话提供的目录与控制操作，退出和过期均由会话持有者清理授权。 */
interface WallProps {
  shopId: string;
  shops: MonitorShop[];
  onSwitch: (id: string) => void;
  channels: MonitorChannel[];
  canManage: boolean;
  canEdit?: boolean;
  canOverlay?: boolean;
  canAnalyze?: boolean;
  calibration?: {
    sessionId: string;
    paused: boolean;
    pause: () => void;
    resume: () => Promise<void>;
  };
  stream: boolean;
  onLogout?: () => void;
  onRefresh: () => void;
  onExpired: () => void;
}

/** 用户确认前不占用额外播放名额，也不更换当前设备。 */
interface Pending {
  from: string;
  target?: number;
  occupant?: string;
  replace?: string;
  pause?: string;
}

/** 只在跨越移动端断点时重排，避免拖动窗口时频繁建立订阅。 */
function subscribeWidth(onChange: () => void): () => void {
  const media = window.matchMedia(compactQuery);
  media.addEventListener("change", onChange);
  /** 卸载时移除同一查询上的监听。 */
  return (): void => media.removeEventListener("change", onChange);
}

/** 小屏默认单画面。 */
function compactScreen(): boolean {
  return window.matchMedia(compactQuery).matches;
}

/** 预渲染时不启动多路订阅。 */
function initialScreen(): boolean {
  return true;
}

/** 单个焦点画面控制热度图层，其他格继续播放实景。 */
export function MonitorWall({
  channels: allChannels, shopId, shops, onSwitch, canManage, canEdit, canOverlay, canAnalyze, calibration,
  stream, onRefresh, onExpired, onLogout,
}: WallProps): JSX.Element {
  const mobile = useSyncExternalStore(subscribeWidth, compactScreen, initialScreen);
  const activity = useContext(PreviewContext);
  const channels = allChannels.filter(
    /** 未绑定通道只在设备管理中出现，不分配窗口。 */
    (channel): boolean => channel.device?.state !== "unbound",
  );
  // 只在打开门店时决定默认布局，定时刷新、撤权和离线不应改变卡片的分屏。
  const [initialLayout] = useState<Layout>(channels.length <= 1 ? 1 : 4);
  const [desktopLayout, setDesktopLayout] = useState(
    /** 当前门店偏好在新的配对会话中重新读取。 */
    (): Layout | undefined => rememberedLayout(shopId, false),
  );
  const [phoneLayout, setPhoneLayout] = useState<Layout>(
    /** 手机默认单路，恢复用户在小屏主动选择的四格。 */
    (): Layout => rememberedLayout(shopId, true) ?? 1,
  );
  useEffect(
    /** 将本机原有双画面偏好迁移到四格，不持久化自动推断的默认值。 */
    (): void => { if (desktopLayout) saveLayout(shopId, false, desktopLayout); },
    [shopId, desktopLayout],
  );
  const [orders, setOrders] = useState<Partial<Record<Layout, string[]>>>({});
  const [selected, select] = useState(channels[0]?.id ?? "");
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [vacancy, setVacancy] = useState<number | null>(null);
  const [zoomed, zoom] = useState(false);
  const [priority, setPriority] = useState<string[]>([]);
  const [retained, setRetained] = useState<MonitorChannel[]>([]);
  const [wide, setWide] = useState(false);
  const [collapsed, collapse] = useState(false);
  const [manage, setManage] = useState(false);
  const [search, setSearch] = useState("");
  const [group, setGroup] = useState("");
  const [heat, setHeat] = useState(false);
  const [metric, setMetric] = useState<HeatMetric>("dwell");
  const [task, setTask] = useState<InlineTask>();
  const [draft, setDraft] = useState<DraftTarget>();
  const [lines, setLines] = useState(true);
  const [useDraft, setUseDraft] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const pageFocus = useRef(new Map<string, string>());
  const [dragging, setDragging] = useState("");
  const wall = useRef<HTMLDivElement>(null);
  const split = mobile ? phoneLayout : desktopLayout ?? initialLayout;
  const directory = new Map<string, MonitorChannel>();
  for (const channel of channels) directory.set(channel.id, channel);
  const slots = orderedSlots(directory, split, orders[split]);
  const order = zoomed ? slots.filter(Boolean) : slots;
  const index = Math.max(0, order.indexOf(selected));
  const count = zoomed ? 1 : split;
  const page = Math.floor(index / count);
  const pageCount = Math.ceil(order.length / count);
  const start = page * count;
  const visible = order.slice(start, start + count).map(
    /** 已停止单路保留其位置，不建立播放器。 */
    (id): MonitorChannel | undefined => closed.has(id) ? undefined : directory.get(id),
  );
  const active = visible[index - start] ?? visible.find(Boolean);
  const playing = playingIds(visible, active?.id ?? "", priority);
  // 可见窗口优先。主动翻页、设备离线、撤权和版本变化均释放旧订阅，避免恢复时误开新流。
  const parked: MonitorChannel[] = [];
  if (stream && !mobile && playing.length) {
    for (const previous of retained) {
      if (playing.length + parked.length >= PREVIEW_LIMIT) break;
      const camera = directory.get(previous.id);
      if (camera?.online && previous.version === camera.version && !closed.has(camera.id) && !visible.includes(camera))
        parked.push(camera);
    }
  }
  // 只在候选集合缩小时丢弃旧引用，已移除的通道不能因后续目录刷新重新挂载。
  if (parked.length < retained.length) setRetained(parked);
  const showHeat = heat && !!active?.heatmap && playing.includes(active.id);
  const focused = vacancy === null && active?.online && playing.includes(active.id) ? active : undefined;
  const analysisPaused = focused?.device?.analysis === false;
  const paused = !!calibration?.paused;
  const validDraft = canOverlay && focused && draft?.channel === focused.id && draft.version === focused.version;
  if (draft && !validDraft) setDraft(undefined);
  const dismissDraft = useCallback(/** 任务失效不影响正式预览和分屏。 */ (): void => setDraft(undefined), []);
  useEffect(/** 离开任务限定的工作台和机位，立即丢弃草稿定位信息。 */ () => {
    if (!draft || paused) return;
    const expiry = window.setTimeout(dismissDraft, Math.max(0, draft.expiresAt - Date.now()));
    const unsubscribe = activity?.subscribe(/** 后台页面不自动恢复草稿。 */ (phase): void => {
      if (phase !== "visible") dismissDraft();
    });
    return /** 仅本次预览可以取消自身。 */ (): void => {
      unsubscribe?.();
      window.clearTimeout(expiry);
    };
  }, [activity, draft, dismissDraft, paused]);
  const editing = canManage && manage && allChannels.length > 0;
  const groups = new Set<string>();
  for (const channel of channels) if (channel.group) groups.add(channel.group);
  const currentGroup = groups.has(group) ? group : "";
  const keyword = channels.length > 4 ? search.trim().toLowerCase() : "";
  const filtered = channels.filter(
    /** 筛选仅影响查找结果，不中断当前视频。 */
    (channel): boolean => (!currentGroup || currentGroup === channel.group) && channel.label.toLowerCase().includes(keyword),
  );
  const online = channels.filter(
    /** 只汇总本次授权可见的摄像头。 */
    (channel): boolean => channel.online,
  ).length;

  useEffect(
    /** 原生全屏由浏览器负责退出，回退模式与窗口放大依次还原。 */
    () => {
      if (paused) return;
      /** 从系统全屏退出时同步恢复工作台控件。 */
      function syncFullscreen(): void {
        setWide(document.fullscreenElement === wall.current);
      }
      /** 不打断浏览器处理下拉列表及设备管理弹窗的 Escape。 */
      function escape(event: KeyboardEvent): void {
        if (event.key !== "Escape" || editing || event.target instanceof HTMLSelectElement) return;
        if (pending) setPending(null);
        else if (vacancy !== null) setVacancy(null);
        else if (wide) {
          if (!document.fullscreenElement) setWide(false);
        } else if (zoomed) zoom(false);
      }
      document.addEventListener("fullscreenchange", syncFullscreen);
      document.addEventListener("keydown", escape);
      /** 退出监控释放键盘和全屏事件监听。 */
      return (): void => {
        document.removeEventListener("fullscreenchange", syncFullscreen);
        document.removeEventListener("keydown", escape);
      };
    }, [editing, pending, wide, zoomed, vacancy, paused],
  );

  /** 收起监控墙时卸载全部媒体和控制连接，布局、页码、焦点和热度仍由本组件保留。 */
  function startTask(target: InlineTask): void {
    if (!calibration || target.channel !== active?.id || vacancy !== null) return;
    if (document.fullscreenElement && document.fullscreenElement === wall.current)
      void document.exitFullscreen().catch(/** 容器卸载后浏览器也会自行退出全屏。 */ (): void => {});
    setWide(false);
    setRetained([]);
    setPending(null);
    setDragging("");
    setDraft(undefined);
    setTask(target);
    calibration.pause();
  }

  /** 编辑器已处理未保存确认。恢复前重新验证登录、门店、摄像头和媒体版本。 */
  function returnToWall(preview?: DraftTarget): void {
    setTask(undefined);
    setLines(true);
    setDraft(preview);
    setUseDraft(!!preview);
    void calibration?.resume();
  }

  /** 浏览器无全屏支持或拒绝请求时，仍提供隐藏侧栏的纯画面模式。 */
  async function toggleFullscreen(): Promise<void> {
    if (wide) {
      if (document.fullscreenElement === wall.current) {
        try { await document.exitFullscreen(); } catch { /* 以浏览器返回的实际状态为准。 */ }
      }
      setWide(document.fullscreenElement === wall.current);
    } else {
      setWide(true);
      try { await wall.current?.requestFullscreen?.(); } catch { /* 保持页面内纯画面模式。 */ }
    }
  }

  /** 只延续当前挂载的通道和顺序，禁止预取未播放的机位。 */
  function preservePlayback(): void {
    if (!stream || mobile) return;
    const current = visible.filter(
      /** 离线、空窗和待播放的设备不能成为隐藏订阅。 */
      (camera): camera is MonitorChannel => !!camera && playing.includes(camera.id),
    );
    setRetained([...current, ...parked]);
    setPriority([...playing, ...parked.map(/** 展开时优先复用原有通道。 */ (camera): string => camera.id)]);
  }

  /** 用户选择分屏时保持焦点通道，并根据该通道位置自动定位到对应页。 */
  function changeSplit(value: Layout): void {
    preservePlayback();
    zoom(false);
    setVacancy(null);
    setPending(null);
    if (active) select(active.id);
    if (value === 8 && !orders[8] && active) {
      const initial = orderedSlots(directory, value);
      const main = Math.floor(initial.indexOf(active.id) / value) * value;
      setOrders({ ...orders, 8: swapSlots(initial, active.id, main) });
    }
    if (mobile) {
      setPhoneLayout(value);
      saveLayout(shopId, true, value);
    } else setDesktopLayout(value);
  }

  /** 恢复明确选中的通道，并保留本页其余仍然可见的订阅。 */
  function focusCamera(id: string): void {
    if (closed.has(id)) {
      const next = new Set(closed);
      next.delete(id);
      setClosed(next);
    }
    setPriority(playing);
    select(id);
    setVacancy(null);
    setPending(null);
  }

  /** 用户确认后才交换槽位。拖到空窗时原窗留空，拖到已有通道时互换。 */
  function placeCamera(id: string, target?: number): void {
    if (target !== undefined && slots[target] !== id)
      setOrders({ ...orders, [split]: swapSlots(slots, id, target) });
    focusCamera(id);
  }

  /** 空位、满屏替换和播放名额各自判断。待播放窗口仅在用户确认后取得名额。 */
  function openCamera(device: MonitorChannel, drop?: number): void {
    const id = device.id;
    if (count === 1) {
      focusCamera(id);
      preservePlayback();
      return;
    }
    const position = drop ?? (vacancy !== null && !visible[vacancy] && vacancy < count ? vacancy : undefined);
    const shown = visible.includes(device);
    const empty = visible.indexOf(undefined);
    const slot = position ?? (shown || empty < 0 ? undefined : empty);
    const original = slot === undefined ? undefined : visible[slot];
    const replace = shown ? undefined : (original ?? (slot === undefined ? active : undefined));
    const target = replace ? slots.indexOf(replace.id) : slot === undefined || original === device ? undefined : start + slot;
    const needsSlot = device.online && !playing.includes(id) && playing.length === PREVIEW_LIMIT;
    const pause = needsSlot && !(replace && playing.includes(replace.id)) ? playing.at(-1) : undefined;
    if (replace || pause) {
      setPending({ from: id, target, occupant: replace?.id ?? original?.id, replace: replace?.id, pause });
      return;
    }
    placeCamera(id, target);
  }

  /** 只清空商家正在使用的本页订阅，其他用户和后台任务继续运行。 */
  function clearWall(): void {
    pageFocus.current.clear();
    setRetained([]);
    setClosed(new Set(directory.keys()));
    setPriority([]);
    setHeat(false);
    setPending(null);
    setVacancy(null);
    zoom(false);
  }

  /** 只释放本浏览器当前预览，保留空窗。选中空窗时不能关闭自动回退的焦点通道。 */
  function closeCurrent(): void {
    if (!active || vacancy !== null) return;
    const next = visible.find(
      /** 在同一页仍有画面时保持其为后续变更布局的焦点。 */
      (camera): boolean => !!camera && camera !== active,
    );
    if (next) select(next.id);
    setClosed(new Set(closed).add(active.id));
    setPending(null);
    setVacancy(null);
    zoom(false);
  }

  /** 在同一分屏内恢复每页的焦点。全空页只借原设备编号定位，不重新播放。 */
  function turnPage(target: number): void {
    if (count === 1) preservePlayback();
    else setRetained([]);
    const entries = order.slice(target * count, (target + 1) * count);
    if (active && count > 1) pageFocus.current.set(count + "." + page, active.id);
    const previous = pageFocus.current.get(count + "." + target);
    const id = previous && entries.includes(previous) && !closed.has(previous)
      ? previous
      : entries.find(/** 仅对仍在显示的通道设置焦点。 */ (entry): boolean => !!entry && !closed.has(entry)) ?? entries.find(Boolean);
    if (id) select(id);
    setPending(null);
    setVacancy(null);
  }

  /** 只消费同一页面内由设备列表发起的拖拽。 */
  function dropOn(event: DragEvent, position: number): void {
    event.preventDefault();
    const source = channels.find(
      /** 丢弃在拖拽过程中权限发生变化的通道。 */
      (device): boolean => device.id === dragging,
    );
    setDragging("");
    if (source) openCamera(source, position);
  }

  /** 绘制平铺的授权设备条目，名称仅取自当前目录。 */
  function listDevice(device: MonitorChannel): JSX.Element {
    return <button key={device.id} type="button" aria-pressed={vacancy === null && active?.id === device.id} draggable
      onDragStart={/** 不将内部通道标识写入系统拖拽数据。 */ (event): void => {
        setDragging(device.id);
        event.dataTransfer.setData("text/plain", "");
      }}
      onDragEnd={/** 释放取消或完成的拖拽。 */ (): void => setDragging("")}
      onClick={/** 点击时选择该摄像头。 */ (): void => openCamera(device)}>
      <Cctv size={17} aria-hidden="true" />
      <span>{device.label}</span>
      <small data-online={device.online}>{deviceStatus(device)}</small>
    </button>;
  }

  /** 视频与热度共同居中，只有活动窗口接收热力层开关。 */
  function renderCell(camera: MonitorChannel | undefined, position: number): JSX.Element {
    if (!camera) {
      const chosen = vacancy === position;
      return <button key={"empty." + position} type="button" className={styles.empty}
        aria-label={"空窗 " + (position + 1)} aria-pressed={chosen}
        onDragOver={/** 接收设备列表中的拖动。 */ (event): void => event.preventDefault()}
        onDrop={/** 空窗也可直接接收已显示或未显示的通道。 */ (event): void => dropOn(event, position)}
        onClick={/** 点击后在列表选择设备，再点一次取消。 */ (): void => {
          setVacancy(chosen ? null : position);
          setPending(null);
          collapse(false);
          if (wide) void toggleFullscreen();
        }}>
        <Plus size={16} />{chosen ? "选择摄像头" : "空窗"}
      </button>;
    }
    const hidden = position >= count;
    const chosen = !hidden && camera === active;
    const id = camera.id;
    const live = hidden || playing.includes(id);
    const canZoom = live && (split !== 1 || zoomed);
    const mayPromote = count === 8 && position !== 0 && chosen && vacancy === null && live;
    /** 在视频墙内部临时放大或还原，保持分屏偏好，不触发浏览器全屏。 */
    function enlarge(): void {
      focusCamera(id);
      preservePlayback();
      zoom(!zoomed);
    }
    return <div key={camera.id} hidden={hidden} inert={hidden} data-active={chosen && vacancy === null} className={styles.cell}
      onDragOver={/** 允许从设备栏拖至窗口。 */ (event): void => event.preventDefault()}
      onDrop={/** 将本地拖拽映射到当前设备位置。 */ (event): void => dropOn(event, position)}>
      {live ? <div className={styles.picture}>
        <MonitorPlayer key={camera.version} shopId={shopId} channel={camera} active={chosen} parked={hidden} heat={chosen && showHeat}
          lines={canOverlay && lines && !hidden ? count === 1 && !showHeat ? "detail" : "brief" : undefined}
          draft={validDraft && useDraft && camera === focused ? draft : undefined} onDismissDraft={dismissDraft}
          tracking={!!canAnalyze && !hidden && camera.online && camera.device?.analysis !== false}
          metric={metric} period="5m" range="auto" opacity={80} onExpired={onExpired} onRefresh={onRefresh} />
      </div> : <div className={styles.status}>
        {camera.online ? <><Play size={17} />待播放</> : <><CameraOff size={17} />{deviceStatus(camera)}</>}
      </div>}
      <button type="button" aria-label={(live || !camera.online ? "选择窗口 " : "播放 ") + camera.label}
        aria-pressed={chosen && vacancy === null} className={styles.pick}
        onClick={/** 点击画面只选择，不向之前标记的空窗移动。 */ (): void => openCamera(camera, position)}
        onDoubleClick={canZoom ? enlarge : undefined} />
      <div className={styles.caption}>
        <span className={styles.label}>{camera.label}</span>
        {mayPromote && <button type="button" aria-label={"移至主窗 " + camera.label} title="移至主窗" className={styles.promote}
          onClick={/** 仅交换当前选中的辅窗和本页大窗。 */ (): void => placeCamera(id, start)}>
          <Pin size={15} /><span>移至主窗</span>
        </button>}
        {canZoom && <button type="button" aria-label={(zoomed ? "还原 " : "放大 ") + camera.label} onClick={enlarge}>
          {zoomed ? <Shrink size={17} /> : <Expand size={17} />}
        </button>}
      </div>
    </div>;
  }

  /** 确认期间允许刷新目录，仅在原位置及将释放的播放名额仍一致时允许提交。 */
  function confirmation(request: Pending): JSX.Element | null {
    const { from, target, occupant, replace, pause } = request;
    const incoming = directory.get(from);
    if (!incoming) return null;
    if (target === undefined) {
      if (!visible.includes(incoming)) return null;
    } else if (target < start || target >= start + count || visible[target - start]?.id !== occupant) return null;
    if (pause && (!incoming.online || playing.includes(from) || playing.length < PREVIEW_LIMIT || playing.at(-1) !== pause)) return null;
    const original = replace && directory.get(replace);
    const stopped = pause && directory.get(pause);
    return <div className={styles.confirm} role="group" aria-label="更换摄像头">
      <span role="status">
        {original && <>将「{original.label}」换成「{incoming.label}」？</>}
        {stopped && <>本页最多同时播放 {PREVIEW_LIMIT} 路，将暂停「{stopped.label}」并播放「{incoming.label}」。</>}
      </span>
      <button type="button" onClick={/** 确认后才将播放额度交给新通道。 */ (): void => placeCamera(from, target)}>
        {replace ? "替换" : "切换播放"}
      </button>
      <button type="button" onClick={/** 放弃替换并维持原画面。 */ (): void => setPending(null)}>取消</button>
    </div>;
  }

  if (task && calibration) return <InlineCalibration shopId={shopId} shops={shops} onSwitch={onSwitch}
    target={task} sessionId={calibration.sessionId} onReturn={returnToWall} />;
  if (paused) return <div className="b-workspace-page">
    <MonitorHeader shopId={shopId} shops={shops} onSwitch={onSwitch} />
    <p role="status">正在核实监控权限…</p>
  </div>;
  const showList = !wide && (mobile || !collapsed);
  const canClear = channels.some(/** 关闭全部也会关闭其他分页的窗口。 */ (channel): boolean => !closed.has(channel.id));
  const preview = {
    current: active && vacancy === null ? { label: active.label, close: closeCurrent,
      calibration: calibration ? { shop: shopId, channel: active.id, open: startTask } : undefined } : undefined,
    canClear, clear: clearWall,
  };
  // 共用同一组稳定的通道键。收起的窗口排在全部可见槽位之后，不参与八格主窗定位。
  const cells = [...visible, ...parked];
  return <div className="b-workspace-page">
    <MonitorHeader shopId={shopId} shops={shops} onSwitch={onSwitch} onLogout={wide ? undefined : onLogout}
      preview={wide ? undefined : preview} />
    <div className={styles.wall} ref={wall} data-wide={wide} data-mobile={mobile}>
      <div className={styles.body}>
        {showList && <aside className={styles.sidebar} aria-label="摄像头列表">
          <div className={styles.listTitle}>
            <h2>摄像头</h2><span>{online}/{channels.length} 在线</span>
            <button type="button" aria-label="刷新设备列表" onClick={onRefresh}><RefreshCw size={15} /></button>
            {!mobile && <button type="button" aria-label="收起设备列表" onClick={/** 收拢左栏。 */ (): void => collapse(true)}><PanelLeftClose size={16} /></button>}
          </div>
          {channels.length > 4 && <input aria-label="查找摄像头" type="search" placeholder="查找摄像头" value={search}
            onChange={/** 按名称过滤。 */ (e): void => setSearch(e.currentTarget.value)} />}
          {groups.size > 0 && <select aria-label="设备分组" value={currentGroup}
            onChange={/** 不选择组时包括未分类设备。 */ (e): void => setGroup(e.currentTarget.value)}>
            <option value="">全部分组</option>
            {Array.from(groups, /** 只展示实际配置过的分组。 */ (name): JSX.Element => <option key={name}>{name}</option>)}
          </select>}
          <div className={styles.devices}>{filtered.map(listDevice)}
            {!filtered.length && <p>{channels.length ? "没有匹配设备" : "暂无可用摄像头"}</p>}
          </div>
          {canManage && !!allChannels.length && <button type="button" className={styles.manage}
            onClick={/** 打开独立的目录编辑弹窗。 */ (): void => setManage(true)}>
            <Settings2 size={16} />管理设备
          </button>}
        </aside>}
        <section className={styles.monitor} aria-label="视频墙">
          <div className={styles.views}>
            {!wide && !showList && <button type="button" aria-label="展开设备列表" onClick={/** 展开左栏。 */ (): void => collapse(false)}><PanelLeftOpen size={16} /></button>}
            <button type="button" aria-pressed={!showHeat}
              onClick={/** 回到实景，保留已获授权的行人框和标线。 */ (): void => {
                setHeat(false);
              }}>
              <Video size={16} />实时画面
            </button>
            {channels.some(/** 关闭所有通道时保留工具栏尺寸。 */ (camera): boolean => camera.heatmap) &&
              <button type="button" disabled={!focused?.heatmap} aria-pressed={showHeat}
                onClick={/** 叠加或关闭热层均不影响当前跟踪和标线。 */ (): void => setHeat(!showHeat)}>
              <Flame size={16} />热力图
            </button>}
            {canOverlay && <div className={styles.layers} role="group" aria-label="标线显示">
              <button type="button" aria-pressed={lines} title="显示或隐藏标定轮廓"
                onClick={/** 标线开关不影响热力或行人框。 */ (): void => setLines(!lines)}>
                <PenLine size={16} />标线
              </button>
              {validDraft && <select aria-label="标线版本" value={lines ? useDraft ? "draft" : "active" : "off"}
                onChange={/** 同一机位同一时刻只显示一个版本。 */ (event): void => {
                  setLines(event.currentTarget.value !== "off");
                  setUseDraft(event.currentTarget.value === "draft");
                }}>
                <option value="active">已生效</option><option value="draft">我的草稿</option><option value="off">关闭</option>
              </select>}
            </div>}
            {canAnalyze && analysisPaused && <span role="status">分析未启用</span>}
            {showHeat && <div role="group" aria-label="热力图指标" className={styles.heatTools}>
              <span className={styles.legend}>低<i aria-hidden="true" />高</span>
              <button type="button" aria-pressed={metric === "dwell"} title="累计停留时间"
                onClick={/** 按区域累计停留人秒展示。 */ (): void => setMetric("dwell")}>停留</button>
              <button type="button" aria-pressed={metric === "passages"} title="经过次数"
                onClick={/** 按区域经过次数展示。 */ (): void => setMetric("passages")}>经过</button>
            </div>}
            {wide && <MonitorActions preview={preview} />}
          </div>
          <div className={styles.stage}>
            <div className={styles.grid} data-count={count}>
              {!channels.length ? <div className={styles.empty}><CameraOff size={28} />暂无可用摄像头</div>
                : stream && playing.length > 0 ? <LiveControlProvider key={shopId} shopId={shopId} onExpired={onExpired} onRefresh={onRefresh}>
                  {cells.map(renderCell)}
                </LiveControlProvider> : cells.map(renderCell)}
            </div>
            {pending && confirmation(pending)}
          </div>
          <div className={styles.controls}>
            <div className={styles.pager} hidden={pageCount < 2}>
              <button type="button" aria-label="上一页" disabled={!page}
                onClick={/** 上一组首路。 */ (): void => turnPage(page - 1)}><ChevronLeft size={17} /></button>
              {page + 1}/{pageCount}
              <button type="button" aria-label="下一页" disabled={page + 1 >= pageCount}
                onClick={/** 下一组首路。 */ (): void => turnPage(page + 1)}><ChevronRight size={17} /></button>
            </div>
            <div className={styles.layouts} role="group" aria-label="分屏">
              <button type="button" aria-label="单画面" aria-pressed={count === 1} onClick={/** 单路。 */ (): void => changeSplit(1)}>
                <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="2" width="16" height="16" rx="1.6" /></svg>
              </button>
              <button type="button" aria-label="四宫格" aria-pressed={count === 4} onClick={/** 四格，包括空位。 */ (): void => changeSplit(4)}>
                <svg viewBox="0 0 20 20" aria-hidden="true">
                  <rect x="2" y="2" width="16" height="16" rx="1.6" /><path d="M10 2V18M2 10H18" />
                </svg>
              </button>
              {!mobile && <>
                <button type="button" aria-label="一主七辅" aria-pressed={count === 8} onClick={/** 主窗跨三行三列。 */ (): void => changeSplit(8)}>
                  <svg viewBox="0 0 20 20" aria-hidden="true">
                    <rect x="2" y="2" width="16" height="16" rx="1.6" />
                    <path d="M14 2V18M2 14H18M6 14V18M10 14V18M14 6H18M14 10H18" />
                    <rect x="4" y="4" width="8" height="8" rx="1" stroke="none" fill="currentColor" />
                  </svg>
                </button>
                <button type="button" aria-label="十六宫格" aria-pressed={count === 16} onClick={/** 四行四列，订阅数另行限制。 */ (): void => changeSplit(16)}>
                  <svg viewBox="0 0 20 20" aria-hidden="true">
                    <rect x="2" y="2" width="16" height="16" rx="1.6" />
                    <path d="M6 2V18M10 2V18M14 2V18M2 6H18M2 10H18M2 14H18" />
                  </svg>
                </button>
              </>}
            </div>
            <button type="button" className={styles.fullscreen} aria-label={wide ? "退出全屏" : "全屏"} onClick={toggleFullscreen}>
              {wide ? <Minimize size={18} /> : <Maximize size={18} />}
            </button>
          </div>
        </section>
      </div>
    </div>
    {editing && <DeviceManager key={allChannels.map(/** 通道增减才重建编辑界面。 */ (channel): string => channel.id).sort().join(",")}
      shopId={shopId} channels={allChannels} onExpired={onExpired} canEdit={canEdit}
      onClose={/** 关闭弹窗后回到预览。 */ (): void => setManage(false)} onRefresh={onRefresh} />}
  </div>;
}
