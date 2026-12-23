/** 工作台机位标定。冻结主码流参考帧，区分本地编辑、独立试算和分析服务实际确认的发布版本。 */
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, CheckCircle2, History, PencilRuler, RotateCw, Save, Send, X } from "lucide-react";
import type { MonitorCamera } from "@/domain/monitor";
import type { AnalysisFrame, AnalysisInput } from "@/domain/monitor-analysis";
import type { MonitorRule, RuleSnapshot } from "@/domain/monitor-rules";
import { createAnonymousId } from "@/lib/anonymous-id";
import { AnalysisView } from "./analysis-view";
import { RuleEditor } from "./rule-editor";
import { analysisMessage, monitorJson, readAnalysisFrame, useAnalysisFrame } from "./use-analysis-frame";
import styles from "./calibration-dialog.module.css";

/** 每个对话框仅服务当前机位，切换门店、锁定或撤回机位时由父级卸载。 */
interface Props {
  shopId: string;
  camera: MonitorCamera;
  onLocked: () => void;
  onClose: () => void;
}

/** 显式保存试算启动时的规则，禁止旧画面使用新几何。 */
type Preview = { input: Extract<AnalysisInput, { mode: "trial" | "published" }>; rule: MonitorRule };
type Reference = Pick<AnalysisFrame, "width" | "height" | "image">;
type ReadFrame = (input: AnalysisInput, signal: AbortSignal) => Promise<AnalysisFrame>;

/** 同一时刻只请求一帧，解码完成后整体替换。掉线和长期未更新时立即停止展示旧人数。 */
function PreviewPanel({ preview, read, reload }: { preview: Preview; read: ReadFrame; reload: () => void }) {
  const sample = useCallback((signal: AbortSignal) => read(preview.input, signal), [preview.input, read]);
  const { frame, error, reset } = useAnalysisFrame(sample);

  return <>
    {reset && <p className={styles.notice}>采集已重新开始，进出与停留从新会话计算。</p>}
    {frame ? <AnalysisView frame={frame} rule={preview.rule} /> :
      <div className={styles.placeholder} role="status">{error || "等待首帧分析结果…"}
        {error && <button onClick={reload}><RotateCw size={14} />重新载入</button>}
      </div>}
  </>;
}

/** 标定会话包含一份本地草稿及服务端版本快照。只有明确保存才写入规则库。 */
export function CalibrationDialog({ shopId, camera, onLocked, onClose }: Props) {
  const root = useRef<HTMLDialogElement>(null);
  const path = "/api/merchant/shops/" + encodeURIComponent(shopId) + "/monitor/cameras/" + encodeURIComponent(camera.id);
  const [snapshot, setSnapshot] = useState<RuleSnapshot | null>(null);
  const [reference, setReference] = useState<Reference | null>(null);
  const [rule, setRule] = useState<MonitorRule | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [editing, setEditing] = useState(false);
  const [history, setHistory] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [revision, setRevision] = useState(0);
  const [reload, setReload] = useState(0);
  const lifecycle = useRef<AbortController | null>(null);
  const published = snapshot?.published;
  const active = snapshot?.active;
  const pending = published && published.version !== active?.version;
  const changed = !!rule && (snapshot?.draft ? JSON.stringify(rule) !== JSON.stringify(snapshot.draft)
    : !!rule.line || !!rule.zones.length);
  const mismatch = !!(rule && reference && (rule.width !== reference.width || rule.height !== reference.height));

  /** 只将分析端实际处理的版本标记为已生效。试算不修改发布快照。 */
  const read = useCallback<ReadFrame>(async (input, signal) => {
    const next = await readAnalysisFrame(path, input, signal, onLocked);
    const applied = next.applied;
    if (applied && !signal.aborted) {
      setSnapshot(current => current?.published?.version === applied.version && current.active?.version !== applied.version
        ? { ...current, active: { ...current.published, at: applied.at } } : current);
    }
    return next;
  }, [path, onLocked]);

  useEffect(() => {
    const dialog = root.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    /** 先读取保存版本，再请求本机主码流，便于恢复未确认发布。 */
    async function load(): Promise<void> {
      if (controller.signal.aborted) return;
      try {
        const saved = await monitorJson<RuleSnapshot>(await fetch(path + "/rules", {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]),
        }), onLocked);
        if (controller.signal.aborted) return;
        setSnapshot(saved);
        const { width, height, image } = await read({ mode: "reference" }, controller.signal);
        if (controller.signal.aborted) return;
        setReference({ width, height, image });
        setRule(saved.draft ?? { width, height, line: null, zones: [] });
        setError("");
      } catch (e) {
        if (!controller.signal.aborted) setError(analysisMessage(e));
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }
    queueMicrotask(() => void load());
    return () => controller.abort();
  }, [path, read, reload, onLocked]);

  useEffect(() => {
    if (!editing && !changed) return;
    /** 浏览器刷新或关闭时保护未保存的标定。 */
    function warn(event: BeforeUnloadEvent): void { event.preventDefault(); event.returnValue = true; }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [editing, changed]);

  /** 切换到另一份规则前显式确认放弃本地修改。 */
  function discard(): boolean {
    return !(editing || changed) || window.confirm("放弃未保存的标定修改？");
  }

  /** 卸载时移除冻结画面和试算订阅。 */
  function close(): void {
    if (discard()) onClose();
  }

  /** 版本冲突时允许用户主动重载，不自动覆盖本地画布。 */
  function restart(): void {
    if (!discard()) return;
    setReference(null);
    setRule(null);
    setSnapshot(null);
    setPreview(null);
    setEditing(false);
    setHistory("");
    setError("");
    setNote("");
    setBusy(true);
    setReload(n => n + 1);
  }

  /** 保留当前几何，仅替换用于标定的参考底图。 */
  async function freeze(): Promise<void> {
    const signal = lifecycle.current?.signal;
    if (!signal || signal.aborted) return;
    setBusy(true);
    setError("");
    try {
      const { width, height, image } = await read({ mode: "reference" }, signal);
      setReference({ width, height, image });
      setNote("参考帧已更新");
    } catch (e) { setError(analysisMessage(e)); }
    finally { setBusy(false); }
  }

  /** 草稿保存、发布和回滚使用同一个乐观锁。成功发布后展示新版本的同帧结果。 */
  async function commit(action: "save" | "publish" | "rollback"): Promise<void> {
    if (!snapshot || !rule) return;
    if (action === "rollback" && !window.confirm("将所选历史规则作为新版发布并替换当前草稿？")) return;
    const signal = lifecycle.current?.signal;
    if (!signal || signal.aborted) return;
    setBusy(true);
    setError("");
    const body = action === "save" ? { rule } : action === "rollback" ? { rollbackVersion: Number(history) } : {};
    try {
      const result = await monitorJson<RuleSnapshot>(await fetch(path + "/rules", {
        method: action === "save" ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: snapshot.version, ...body }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      }), onLocked);
      if (signal.aborted) return;
      setSnapshot(result);
      setHistory("");
      setRule(result.draft);
      setNote(action === "save" ? "草稿已保存" : "");
      if (action !== "save" && result.published) {
        setRevision(n => n + 1);
        setPreview({ input: { mode: "published", version: result.published.version }, rule: result.published.rule });
      }
    } catch (e) { setError(analysisMessage(e)); }
    finally { setBusy(false); }
  }

  /** 新试算使用独立标识，即使同机位的多个浏览器也不混用草稿统计。 */
  function trial(): void {
    if (rule) setPreview({ input: { mode: "trial", trialId: createAnonymousId(), rule }, rule });
  }

  const canEdit = !busy && !editing && !preview && !mismatch;
  const historyItems = snapshot?.history.slice(1) ?? [];
  return <dialog className={styles.dialog} ref={root} aria-label={camera.name + "标定与试算"}
    onCancel={event => { event.preventDefault(); close(); }}>
    <header className={styles.header}>
      <div className={styles.heading}><PencilRuler size={19} aria-hidden /><h2>{camera.name}</h2><span>标定与试算</span></div>
      <button aria-label="关闭标定" className="b-icon-button" onClick={close}><X size={18} /></button>
    </header>
    <div className={styles.body}>
      <div className={styles.bar}>
        <div className={styles.tabs}>
          <button aria-pressed={!preview} onClick={() => setPreview(null)}>规则标定</button>
          <button aria-pressed={preview?.input.mode === "trial"} disabled={busy || editing || mismatch || !rule}
            onClick={() => { if (preview?.input.mode !== "trial") trial(); }}>草稿试算</button>
          <button aria-pressed={preview?.input.mode === "published"} disabled={busy || editing || !published || !rule}
            onClick={() => published && setPreview({ input: { mode: "published", version: published.version }, rule: published.rule })}>
            发布版调试
          </button>
        </div>
        <span className={styles.status} role="status">
          {pending ? "v" + published.version + " 等待生效" + (active ? " · 上一版 v" + active.version : "")
            : active ? <><CheckCircle2 size={15} />v{active.version} 已生效 · {new Date(active.at).toLocaleString("zh-CN")}</>
              : "尚未发布"}
        </span>
      </div>
      {error && <div className={styles.error} role="alert">{error}
        <button onClick={restart} disabled={busy}><RotateCw size={14} />重新载入</button>
      </div>}
      {!reference || !rule ? !error && <div className={styles.placeholder} role="status">正在获取主码流参考帧…</div>
        : <>
          <div hidden={!!preview}>
            {mismatch ? <div className={styles.placeholder}>
              <p>画幅已由 {rule.width} × {rule.height} 改为 {reference.width} × {reference.height}，需重新标定。</p>
              <button onClick={() => {
                if (discard()) setRule({ width: reference.width, height: reference.height, line: null, zones: [] });
              }}>使用当前画幅重新绘制</button>
            </div> : <fieldset className={styles.field} disabled={busy} inert={busy}>
              <RuleEditor key={revision} image={"data:image/jpeg;base64," + reference.image}
                rule={rule} onPendingChange={setEditing} onChange={next => { setRule(next); setNote(""); }} />
            </fieldset>}
          </div>
          {preview ? <PreviewPanel read={read} preview={preview} reload={restart}
            key={preview.input.mode === "trial" ? preview.input.trialId : "v" + preview.input.version} /> :
            <div className={styles.details}>
              <button onClick={freeze} disabled={busy || editing}><Camera size={15} />更新参考帧</button>
              <span>主码流 · {reference.width} × {reference.height}</span>
              {historyItems.length > 0 && <div className={styles.history}>
                <History size={15} />
                <select aria-label="历史版本" value={history} disabled={!canEdit || changed} onChange={event => setHistory(event.target.value)}>
                  <option value="">历史版本</option>
                  {historyItems.map(item => <option key={item.version} value={item.version}
                    disabled={item.rule.width !== reference.width || item.rule.height !== reference.height}>
                    v{item.version} · {item.rule.line ? "有门线" : "无门线"} · {item.rule.zones.length} 个区域</option>)}
                </select>
                <button disabled={!history || !canEdit || changed} onClick={() => commit("rollback")}>回滚并发布</button>
              </div>}
            </div>}
        </>}
    </div>
    <footer className={styles.footer}>
      <span>{preview ? "仅统计本次分析会话，包含画面内所有行人，不计入正式客流。" :
        editing ? "请先完成绘制或取消当前操作。" : changed ? "草稿尚未保存" : note || "保存草稿后可发布新规则。"}</span>
      {preview ? <>
        {preview.input.mode === "trial" && <button onClick={trial}><RotateCw size={15} />重新试算</button>}
        <button className="b-button-primary" onClick={() => setPreview(null)}>返回标定</button>
      </> : <>
        <button disabled={!canEdit || !changed} onClick={() => commit("save")}><Save size={15} />保存草稿</button>
        <button className="b-button-primary" disabled={!canEdit || changed || !rule || (!rule.line && !rule.zones.length) ||
          JSON.stringify(rule) === JSON.stringify(published?.rule)} onClick={() => commit("publish")}>
          <Send size={15} />发布规则
        </button>
      </>}
    </footer>
  </dialog>;
}
