/** 门店单镜客流标定。只有用户打开时才获取配置和本地静帧，保存不触发播放协商。 */
import { useEffect, useId, useRef, useState, type MouseEvent } from "react";
import { ArrowLeftRight, Plus, RefreshCw, Save, Trash2, Undo2, X } from "lucide-react";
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
  onClose: (saved?: AnalysisConfig) => void;
}

/** 线段点两次完成，多边形由用户明确结束并自动闭合。 */
type Tool = "line" | "inside" | "outside" | "zone";

/** 标定操作在当前对话框内暂存，首次创建按正在观看的码流取图。 */
export function AnalysisEditor({ shopId, camera, video, quality, hasSub, onClose }: EditorProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const still = useRef<HTMLCanvasElement>(null);
  const lines = useRef<HTMLCanvasElement>(null);
  const session = useRef<AbortController | null>(null);
  const title = useId();
  const [base, setBase] = useState<AnalysisConfig>();
  const [rule, setRule] = useState<AnalysisRule>();
  const [tool, setTool] = useState<Tool>();
  const [points, setPoints] = useState<AnalysisPoint[]>([]);
  const [aspect, setAspect] = useState(0);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const path = analyticsPath(shopId) + "/config";
  const { id, sourceId } = camera;
  const same = quality === rule?.quality;
  const door = rule?.door;
  const canDraw = same && !!aspect && !tool;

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
        if (!result.ok) throw new Error();
        const config = analysisConfigSchema.parse(await result.json());
        if (controller.signal.aborted) return;
        setBase(config);
        setRule(config.cameras.find(/** 换源后须重新绑定。 */ c => c.cameraId === id && c.sourceId === sourceId) ?? {
          cameraId: id, sourceId, quality, revision: 0, enabled: false, fps: 5, zones: [],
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
  }, [path, id, sourceId, quality]);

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
      setError("暂时没有可用的静帧，请等画面恢复后再试。");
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
    freeze();
    video?.addEventListener("loadeddata", freeze);
    document.addEventListener("visibilitychange", visibility);
    return /** 释放静帧和媒体事件。 */ () => {
      target.width = 0;
      video?.removeEventListener("loadeddata", freeze);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [same, video]);

  useEffect(/** 画布与无黑边静帧同尺寸，窗口变化和撤销点位都重画。 */ () => {
    const target = lines.current;
    if (!rule || !same || !aspect || !target) return;
    /** 高分屏上维持边线与标签清晰。 */
    function draw(): void {
      if (!target?.clientWidth || !target.clientHeight || !rule) return;
      resizeLayer(target, target.clientWidth, target.clientHeight);
      paintRules(target, rule, undefined, points);
    }
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(draw);
    observer?.observe(target);
    draw();
    return /** 解除当前标定画布的尺寸监听。 */ () => observer?.disconnect();
  }, [aspect, same, rule, points]);

  /** 进入或结束一个绘图动作，只改临时点位，取消时保留原标定。 */
  function begin(next?: Tool): void {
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
      if (!generated.success) return setError("门线过短或贴近画面边界，请重新选择终点。");
      setRule({ ...rule, door: generated.data });
      begin();
    } else if (points.length < 64) setPoints([...points, point]);
    else setError("每个区域最多 64 个点。");
  }

  /** 区域不能自交。门线的两个确认区必须分居两侧。 */
  function finish(): void {
    if (!rule || !tool || tool === "line") return;
    if (!analysisPolygonSchema.safeParse(points).success) return setError("边界不能交叉、折返或重叠，请撤销后修改。");
    if (tool === "zone") {
      const zone = { key: createAnonymousId(), label: "区域 " + (rule.zones.length + 1), polygon: points };
      setRule({ ...rule, zones: [...rule.zones, zone] });
    } else {
      const updated = analysisDoorSchema.safeParse({ ...door, [tool]: points });
      if (!updated.success) return setError("请在门线对应的一侧绘制确认区。");
      setRule({ ...rule, door: updated.data });
    }
    begin();
  }

  /** 携带基础版本提交全店配置，冲突时保留草稿，绝不覆盖其他人新保存的规则。 */
  async function save(): Promise<void> {
    const signal = session.current?.signal;
    if (!signal || !base || !rule || saving || tool) return;
    const cameras = base.cameras.filter(/** 原样保留其他机位。 */ c => c.cameraId !== id);
    const checked = analysisConfigSchema.safeParse({ version: base.version, cameras: [...cameras, rule] });
    if (!checked.success) return setError("请检查区域名称、边界和门线，名称为 1 至 40 个字符。");
    setSaving(true);
    setError("");
    try {
      const result = await fetch(path, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(checked.data), signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      });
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
        <label>检测码流<select value={rule.quality} disabled={!hasSub || !!tool || !!door || !!rule.zones.length}
          onChange={/** 禁止跨裁切复用已有的标定。 */ e => {
            setAspect(0);
            setRule({ ...rule, quality: e.target.value === "sub" ? "sub" : "main" });
          }}>
          <option value="main">主码流</option>{hasSub && <option value="sub">子码流</option>}
        </select></label>
        <label>检测频率<select value={rule.fps}
          onChange={/** 不改变预览帧率。 */ e => {
            const fps = Number(e.target.value);
            if (fps === 3 || fps === 5 || fps === 10) setRule({ ...rule, fps });
          }}>
          {[3, 5, 10].map(/** 每秒采样帧数。 */ fps => <option value={fps} key={fps}>{fps} 帧/秒</option>)}
        </select></label>
      </div>
      <div className={styles.frame}>
        <div className={styles.picture} hidden={!same || !aspect}>
          <canvas ref={still} />
          <canvas ref={lines} aria-label="标定画面" onClick={addPoint} data-editing={!!tool} />
        </div>
        {!same ? <p>请先关闭设置，将预览切到{rule.quality === "main" ? "主" : "子"}码流后再绘制。</p>
          : !aspect && <p>等待直播画面，可先设置分析参数。</p>}
      </div>
      <div className={styles.tools}>
        {tool ? <>
          <p>{tool === "line" ? "点击门线的" + (points.length ? "终点" : "起点") :
            "沿" + (tool === "zone" ? "区域" : tool === "inside" ? "门内" : "门外") +
              "边界依次点选，至少 3 点。已选 " + points.length + " 点"}</p>
          <button type="button" disabled={!points.length}
            onClick={/** 只撤回当前未完成多边形的末点。 */ () => { setError(""); setPoints(points.slice(0, -1)); }}>
            <Undo2 size={14} />撤销点</button>
          <button type="button" onClick={/** 丢弃临时点。 */ () => begin()}>取消绘制</button>
          {tool !== "line" && <button type="button" className={styles.primary} disabled={points.length < 3}
            onClick={finish}>完成绘制</button>}
        </> : <>
          <p>按行人落脚位置标定，更新静帧不影响直播。</p>
          <button type="button" disabled={!same}
            onClick={/** 重新从当前媒体取图。 */ () => { if (still.current) capture(still.current, video); }}>
            <RefreshCw size={14} />更新静帧</button>
        </>}
      </div>
      <div className={styles.tools}>
        <strong>出入口</strong>
        <button type="button" disabled={!canDraw}
          onClick={/** 以两点定义双向门线。 */ () => begin("line")}>{door ? "重画门线" : "画门线"}</button>
        {door && <>
          <button type="button" disabled={!canDraw} onClick={/** 交换进出方向。 */ () =>
            setRule({ ...rule, door: { ...door, inside: door.outside, outside: door.inside } })}>
            <ArrowLeftRight size={14} />对调内外</button>
          <button type="button" disabled={!canDraw}
            onClick={/** 按真实地面轮廓重画门内确认区。 */ () => begin("inside")}>画门内</button>
          <button type="button" disabled={!canDraw}
            onClick={/** 按真实地面轮廓重画门外确认区。 */ () => begin("outside")}>画门外</button>
          <button type="button" disabled={!!tool}
            onClick={/** 移除本机位的进出统计。 */ () => setRule({ ...rule, door: undefined })}>移除门线</button>
        </>}
      </div>
      <p>{door ? "从门外穿过门线到门内记为进店，反向记为出店。" : "点击门线两端自动生成门内、门外确认区。"}</p>
      <div className={styles.tools}>
        <strong>统计区域 · {rule.zones.length}/16</strong>
        <button type="button" disabled={!canDraw || rule.zones.length >= 16}
          onClick={/** 区域名称可在完成后编辑。 */ () => begin("zone")}><Plus size={14} />画区域</button>
      </div>
      {!!rule.zones.length && <div className={styles.zones}>
        {rule.zones.map(/** 区域名称与标定点以稳定的统计键关联。 */ (zone, i) => <div key={zone.key}>
          <input aria-label={"区域 " + (i + 1) + " 名称"} maxLength={40} value={zone.label}
            onChange={/** 改名不修改几何。 */ e => setRule({ ...rule,
              zones: rule.zones.map(/** 只更新当前行。 */ z => z === zone ? { ...z, label: e.target.value } : z),
            })} />
          <button type="button" aria-label={"删除" + zone.label} disabled={!!tool}
            onClick={/** 移除本次草稿中的指定区域。 */ () => setRule({ ...rule,
              zones: rule.zones.filter(/** 保留其余统计键。 */ z => z !== zone),
            })}><Trash2 size={15} /></button>
        </div>)}
      </div>}
      {hasSub && (door || !!rule.zones.length) && <p>不同码流的画幅可能不同，切换检测码流前需先移除门线和区域。</p>}
    </fieldset> : !error && <p className={styles.loading}>正在读取客流设置…</p>}
    {error && <p className={styles.error} role="alert">{error}</p>}
    <footer>
      <span>{rule && !rule.enabled ? "分析未启用，保存后不会运行。" :
        rule?.revision ? "修改规则后，当前机位重新累计统计。" : "关闭预览后，已启用的分析仍会运行。"}</span>
      <button type="button" disabled={saving} onClick={close}>取消</button>
      <button type="button" className={styles.primary} disabled={saving || !rule || !!tool} onClick={save}>
        <Save size={15} />{saving ? "保存中" : "保存设置"}</button>
    </footer>
  </dialog>;
}
