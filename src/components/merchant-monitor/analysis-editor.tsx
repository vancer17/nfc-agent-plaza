/** 门店单镜客流标定。只有用户打开时才获取配置和本地静帧，保存不触发播放协商。 */
import { useEffect, useId, useRef, useState, type MouseEvent } from "react";
import { ArrowLeftRight, Pencil, Plus, RefreshCw, Save, Trash2, Undo2, X } from "lucide-react";
import type { MonitorCamera } from "@/domain/monitor";
import {
  analysisConfigSchema, analysisDoorSchema, analysisPolygonSchema,
  type AnalysisConfig, type AnalysisPoint, type AnalysisRule,
} from "@/domain/monitor-analytics";
import { createAnonymousId } from "@/lib/anonymous-id";
import { paintRules, resizeLayer } from "./analysis-drawing";
import { analyticsPath } from "./analysis-feed";
import { doorFromLine, pickPoint } from "./analysis-geometry";
import styles from "./analysis-editor.module.css";

/** 对话框只使用已获授权的播放器引用，不请求摄像头或网关的访问凭据。 */
interface EditorProps {
  shopId: string;
  camera: MonitorCamera;
  video: HTMLVideoElement | null;
  quality: AnalysisRule["quality"];
  hasSub: boolean;
  onLocked?: (status: number) => void;
  onMatchPreview?: (quality: AnalysisRule["quality"]) => void;
  onClose: (saved?: AnalysisConfig) => void;
}

/** 线段点两次完成，多边形由用户明确结束并自动闭合。 */
type Tool = "line" | "inside" | "outside" | "zone";

/** 标定操作在当前对话框内暂存，首次创建按正在观看的码流取图。 */
export function AnalysisEditor({ shopId, camera, video, quality, hasSub, onMatchPreview, onLocked, onClose }: EditorProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const still = useRef<HTMLCanvasElement>(null);
  const lines = useRef<HTMLCanvasElement>(null);
  const session = useRef<AbortController | null>(null);
  const title = useId();
  const [base, setBase] = useState<AnalysisConfig>();
  const [rule, setRule] = useState<AnalysisRule>();
  const [tool, setTool] = useState<Tool>();
  const [redraw, setRedraw] = useState<string>();
  const [points, setPoints] = useState<AnalysisPoint[]>([]);
  const [aspect, setAspect] = useState(0);
  const [initialQuality] = useState(quality);
  const [adjusting, setAdjusting] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const path = analyticsPath(shopId) + "/config";
  const { id, sourceId } = camera;
  const same = quality === rule?.quality;
  const door = rule?.door;
  const canDraw = same && !!aspect && !tool;
  const original = base?.cameras.find(c => c.cameraId === id);
  // 设备展示名和区域名称不改变统计。保存前按服务端的标定修订语义提示重新累计。
  const recount = rule && original && (rule.enabled !== original.enabled ||
    JSON.stringify(rule.door) !== JSON.stringify(original.door) || rule.zones.length !== original.zones.length ||
    rule.zones.some((z, i) => z.key !== original.zones[i].key ||
      JSON.stringify(z.polygon) !== JSON.stringify(original.zones[i].polygon)));
  const changed = !!rule && (original ? recount || rule.zones.some((z, i) => z.label !== original.zones[i].label)
    : rule.enabled || !!door || !!rule.zones.length);
  const redrawing = redraw && rule?.zones.find(zone => zone.key === redraw)?.label;

  useEffect(/** 打开时锁定编辑基础版本，跨店、锁屏、关闭时中止进行中的读写。 */ () => {
    const element = dialog.current!;
    element.showModal();
    const controller = new AbortController();
    session.current = controller;
    /** 加载失败不构造空配置，防止覆盖其他机位。 */
    async function load(): Promise<void> {
      if (controller.signal.aborted) return;
      try {
        const result = await fetch(path, {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]),
        });
        if (controller.signal.aborted) return;
        if (onLocked && [401, 403, 404].includes(result.status)) return onLocked(result.status);
        if (!result.ok) throw new Error();
        const config = analysisConfigSchema.parse(await result.json());
        if (controller.signal.aborted) return;
        setBase(config);
        setRule(config.cameras.find(/** 换源后须重新绑定。 */ c => c.cameraId === id && c.sourceId === sourceId) ?? {
          cameraId: id, sourceId, quality: initialQuality, revision: 0, enabled: false, fps: 5, zones: [],
        });
      } catch {
        if (!controller.signal.aborted) setError("暂时无法读取客流设置，请关闭后重试。");
      }
    }
    queueMicrotask(/** 略过开发环境已撤销的探测挂载。 */ () => void load());
    return /** 对话框销毁前不再接受异步响应。 */ () => {
      controller.abort();
      element.close();
    };
  }, [path, id, sourceId, initialQuality, onLocked]);

  /** 冻结当前播放器原始画幅，在本机内存中使用，用户可按需更新。 */
  function capture(target: HTMLCanvasElement, source: HTMLVideoElement | null): void {
    const ctx = target.getContext("2d");
    if (!ctx || !source?.videoWidth || !source.videoHeight || source.readyState < 2) return;
    target.width = source.videoWidth;
    target.height = source.videoHeight;
    try {
      ctx.drawImage(source, 0, 0);
      setAspect(target.width / target.height);
    } catch {
      setAspect(0);
      setError("暂时没有可用画面，请稍后重试。");
    }
  }

  useEffect(/** 切换分析码流后禁止跨画幅复用标定图。 */ () => {
    const target = still.current;
    if (!target || !same) return;
    /** 等待此机位的首帧到达，不新建连接。 */
    function freeze(): void {
      if (target && !document.hidden) capture(target, video);
    }
    /** 页面不可见时擦除静帧，恢复后重新采集。 */
    function visibility(): void {
      if (document.hidden && target) {
        target.width = 0;
        setAspect(0);
      } else freeze();
    }
    // 手动切回客流画面时只等待新视频的首帧，避免抓到切换前的图像。
    if (initialQuality === quality) freeze();
    video?.addEventListener("loadeddata", freeze);
    document.addEventListener("visibilitychange", visibility);
    return /** 释放静帧和媒体事件。 */ () => {
      target.width = 0;
      video?.removeEventListener("loadeddata", freeze);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [same, video, initialQuality, quality]);

  useEffect(/** 画布与无黑边静帧同尺寸，窗口变化和撤销点位都重画。 */ () => {
    const target = lines.current;
    if (!rule || !same || !aspect || !target) return;
    /** 高分屏上维持边线与标签清晰。 */
    function draw(): void {
      if (!target?.clientWidth || !target.clientHeight || !rule) return;
      resizeLayer(target, target.clientWidth, target.clientHeight);
      paintRules(target, rule, "editor", points);
    }
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(draw);
    observer?.observe(target);
    draw();
    return /** 解除当前标定画布的尺寸监听。 */ () => observer?.disconnect();
  }, [aspect, same, rule, points]);

  /** 进入或结束一个绘图动作，只改临时点位，取消时保留原标定。 */
  function begin(next?: Tool, zoneKey?: string): void {
    setRedraw(zoneKey);
    setPoints([]);
    setTool(next);
    setError("");
  }

  /** 转为有效画面内的归一化坐标。门线完成时自动生成门内外确认区。 */
  function addPoint(event: MouseEvent<HTMLCanvasElement>): void {
    if (!tool || !rule || saving) return;
    const point = pickPoint(event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY);
    if (!point) return;
    setError("");
    if (tool === "line" && points.length) {
      const generated = analysisDoorSchema.safeParse(doorFromLine([points[0], point], aspect));
      if (!generated.success) return setError("出入口过短或贴近画面边缘，请重选终点。");
      setRule({ ...rule, door: generated.data });
      begin();
    } else if (points.length < 64) setPoints([...points, point]);
    else setError("每个区域最多 64 个点。");
  }

  /** 区域不能自交。门线的两个确认区必须分居两侧。 */
  function finish(): void {
    if (!rule || !tool || tool === "line") return;
    if (!analysisPolygonSchema.safeParse(points).success) return setError("边界不能交叉、折返或重叠，请撤销后修改。");
    if (tool === "zone" && redraw) {
      setRule({ ...rule, zones: rule.zones.map(zone => zone.key === redraw ? { ...zone, polygon: points } : zone) });
    } else if (tool === "zone") {
      // 按本机位已用名称选取空号，删除、改名不会重排保留的区域。
      const names = new Set(rule.zones.map(zone => zone.label.normalize("NFKC").replace(/\s+/g, "")));
      let number = 1;
      while (names.has("区域" + number)) number++;
      const zone = { key: createAnonymousId(), label: "区域 " + number, polygon: points };
      setRule({ ...rule, zones: [...rule.zones, zone] });
    } else {
      const updated = analysisDoorSchema.safeParse({ ...door, [tool]: points });
      if (!updated.success) return setError("请在出入口对应的一侧绘制范围。");
      setRule({ ...rule, door: updated.data });
    }
    begin();
  }

  /** 携带基础版本提交全店配置，冲突时保留草稿，绝不覆盖其他人新保存的规则。 */
  async function save(): Promise<void> {
    const signal = session.current?.signal;
    if (!signal || !base || !rule || saving || tool) return;
    // 修改已有标定时保持各机位在经营依据中的顺序。
    const cameras = base.cameras.slice();
    const index = cameras.findIndex(c => c.cameraId === id);
    if (index < 0) cameras.push(rule);
    else cameras[index] = rule;
    const checked = analysisConfigSchema.safeParse({ version: base.version, cameras });
    if (!checked.success) return setError("请检查出入口、区域边界和名称，名称为 1 至 40 个字符。");
    setSaving(true);
    setError("");
    try {
      const result = await fetch(path, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(checked.data), signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      });
      if (signal.aborted) return;
      if (onLocked && [401, 403, 404].includes(result.status)) return onLocked(result.status);
      const data = await result.json();
      if (signal.aborted) return;
      if (!result.ok) {
        setError(result.status === 409 ? "规则或视频源已变更，请关闭后重新打开客流设置。" :
          typeof data?.error === "string" ? data.error : "设置未保存，请重试。");
        return;
      }
      onClose(analysisConfigSchema.parse(data));
    } catch {
      if (!signal.aborted) setError("无法确认保存结果，请检查网络后重新打开客流设置。");
    } finally {
      if (!signal.aborted) setSaving(false);
    }
  }

  /** 显式关闭或 Esc 均不提交未保存的修改。 */
  function close(): void {
    if (!saving) onClose();
  }

  return <dialog ref={dialog} aria-labelledby={title} className={styles.dialog}
    onCancel={/** 保存中拦截原生 Esc。 */ event => { event.preventDefault(); close(); }}>
    <header><h2 id={title}>客流设置 · {camera.name}</h2>
      <button type="button" aria-label="关闭客流设置" disabled={saving} onClick={close}><X size={18} /></button></header>
    {rule ? <fieldset disabled={saving} className={styles.body}>
      <div className={styles.options}>
        <label><input type="checkbox" checked={rule.enabled}
          onChange={/** 只更改本机位的边缘任务。 */ e => setRule({ ...rule, enabled: e.target.checked })} />启用客流分析</label>
        {same && !tool && <button type="button" disabled={!aspect}
          onClick={() => { if (still.current) capture(still.current, video); }}>
          <RefreshCw size={14} />刷新画面</button>}
      </div>
      <div className={styles.frame}>
        <div className={styles.picture} hidden={!same || !aspect}>
          <canvas ref={still} />
          <canvas ref={lines} aria-label="标定画面" onClick={addPoint} data-editing={!!tool} />
        </div>
        {!same ? <div className={styles.mismatch}>
          {hasSub && onMatchPreview ? <>
            <p>绘制时需要使用原来的分析画面。</p>
            <button type="button" onClick={() => onMatchPreview(rule.quality)}>切换到分析画面</button>
          </> : <p>分析画面暂不可用，请检查摄像头。</p>}
        </div> : !aspect && <p>正在等待直播画面…</p>}
      </div>
      {tool && <div className={styles.tools}>
        <p role="status">{tool === "line" ? "点击出入口的" + (points.length ? "终点" : "起点") :
          "沿" + (redrawing || (tool === "zone" ? "区域" : tool === "inside" ? "门内" : "门外")) +
            "边界依次点选，至少 3 点。已选 " + points.length + " 点"}</p>
        <button type="button" disabled={!points.length}
          onClick={/** 只撤回当前未完成多边形的末点。 */ () => { setError(""); setPoints(points.slice(0, -1)); }}>
          <Undo2 size={14} />撤销点</button>
        <button type="button" onClick={/** 丢弃临时点。 */ () => begin()}>取消绘制</button>
        {tool !== "line" && <button type="button" className={styles.primary} disabled={points.length < 3}
          onClick={finish}>完成绘制</button>}
      </div>}
      <div className={styles.tools}>
        <strong>出入口</strong>
        <button type="button" disabled={!canDraw}
          onClick={() => begin("line")}>{door ? "重新绘制" : "设置出入口"}</button>
        {door && <>
          <button type="button" disabled={!canDraw} onClick={() =>
            setRule({ ...rule, door: { ...door, inside: door.outside, outside: door.inside } })}>
            <ArrowLeftRight size={14} />反转方向</button>
          <button type="button" disabled={!canDraw} aria-expanded={adjusting}
            onClick={() => setAdjusting(!adjusting)}>调整范围</button>
          <button type="button" disabled={!!tool}
            onClick={() => { setRule({ ...rule, door: undefined }); setAdjusting(false); }}>移除出入口</button>
        </>}
      </div>
      {door && adjusting && <div className={styles.tools}>
        <p>分别绘制进店前和进店后经过的地面范围。</p>
        <button type="button" disabled={!canDraw} onClick={() => begin("outside")}>绘制门外</button>
        <button type="button" disabled={!canDraw} onClick={() => begin("inside")}>绘制门内</button>
      </div>}
      <div className={styles.tools}>
        <strong>统计区域</strong>
        {rule.zones.length < 16 ? <button type="button" disabled={!canDraw}
          onClick={() => begin("zone")}><Plus size={14} />添加区域</button> : <p>已达到 16 个区域上限</p>}
      </div>
      {!!rule.zones.length && <div className={styles.zones}>
        {rule.zones.map(/** 区域名称与标定点以稳定的统计键关联。 */ (zone, i) => <div key={zone.key}>
          <input aria-label={"区域 " + (i + 1) + " 名称"} maxLength={40} value={zone.label}
            onChange={/** 改名不修改几何。 */ e => setRule({ ...rule,
              zones: rule.zones.map(/** 只更新当前行。 */ z => z === zone ? { ...z, label: e.target.value } : z),
            })} />
          <button type="button" aria-label={"重画" + zone.label} title="重新绘制区域" disabled={!canDraw}
            onClick={() => begin("zone", zone.key)}><Pencil size={15} /></button>
          <button type="button" aria-label={"删除" + zone.label} title="删除区域" disabled={!!tool}
            onClick={/** 移除本次草稿中的指定区域。 */ () => setRule({ ...rule,
              zones: rule.zones.filter(/** 保留其余统计键。 */ z => z !== zone),
            })}><Trash2 size={15} /></button>
        </div>)}
      </div>}
    </fieldset> : !error && <p className={styles.loading}>正在读取客流设置…</p>}
    {error && <p className={styles.error} role="alert">{error}</p>}
    <footer>
      {recount || (tool && original) ? <span>修改后将重新累计，历史记录保留。</span> :
        rule && !rule.enabled && changed && <span>客流分析未开启。</span>}
      <button type="button" disabled={saving} onClick={close}>取消</button>
      <button type="button" className={styles.primary} disabled={saving || !changed || !!tool} onClick={save}>
        <Save size={15} />{saving ? "保存中" : "保存设置"}</button>
    </footer>
  </dialog>;
}
