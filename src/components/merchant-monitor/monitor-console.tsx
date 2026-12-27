/** 门店会话与同步。设备树和分屏各自维护版本，媒体来源由边缘服务提供。 */
"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ShieldCheck, VideoOff } from "lucide-react";
import type { MonitorTree } from "@/domain/monitor-tree";
import type { MonitorConfig, MonitorLayoutInput, MonitorSource } from "@/domain/monitor";
import { MonitorHeading } from "./monitor-header";
import { MonitorWall } from "./monitor-wall";
import styles from "./monitor-console.module.css";

/** 设备树与分屏独立保存，共用同一份视频源清单。 */
type Snapshot = { config: MonitorConfig; sources: MonitorSource[]; tree: MonitorTree; unavailableShops?: string[] };
const sessionPath = "/api/merchant/monitor-session";

/** 拒绝回退已保存的布局版本。同版本下仍检查边缘清单、机位名称及自动分屏变化。 */
function applyPoll(current: Snapshot | null, next: Snapshot): Snapshot {
  if (!current) return next;
  // 迟到的轮询不能回滚任意一次独立提交，清单同版本增删依然需要处理。
  const oldLayout = next.config.version < current.config.version;
  const oldTree = next.tree.version < current.tree.version;
  if ((oldLayout && next.tree.version <= current.tree.version) ||
      (oldTree && next.config.version <= current.config.version)) return current;
  const wall = oldLayout ? current : next;
  const tree = oldTree ? current.tree : next.tree;
  const merged = { ...wall, tree };
  return JSON.stringify(current) === JSON.stringify(merged) ? current : merged;
}

/** 只展示应用接口的业务错误，避免输出网关原始响应。 */
async function responseMessage(response: Response): Promise<string> {
  const data = await response.json().catch(() => null);
  return typeof data?.error === "string" ? data.error : "监控服务暂不可用。";
}

/** 同一组件仅服务一个门店范围。网页离开或锁定后不保留播放器及访问码。 */
export function MonitorConsole({ shopId, shops, initialCamera, initialEdit }: {
  shopId?: string;
  initialCamera?: string;
  initialEdit?: "tree" | "analytics";
  shops: { id: string; name: string }[];
}) {
  const path = shopId ? "/api/merchant/shops/" + encodeURIComponent(shopId) + "/monitor" : "/api/merchant/monitor";
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  const [locked, setLocked] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const session = useRef<AbortController | null>(null);

  /** 立即中止读写、卸载视频并销毁草稿。门店已不可管理时不能靠重新解锁恢复。 */
  const lock = useCallback((shopMissing = false): void => {
    session.current?.abort();
    setLocked(!shopMissing);
    setSnapshot(null);
    setMessage(shopMissing ? "找不到可管理的门店。" : "");
    setBusy(false);
  }, []);

  /** 配置读取与写入使用同一套失效判定，门店归属变化由接口返回 404。 */
  const revoked = useCallback((status: number): boolean => {
    if (![401, 403, 404].includes(status)) return false;
    lock(status === 404);
    return true;
  }, [lock]);

  useEffect(() => {
    if (locked) return;
    const controller = new AbortController();
    session.current = controller;
    let timer: ReturnType<typeof setTimeout>;
    /** 轮询按单次请求完成时间串行调度，连接异常时停止预览并在下个周期重新校验。 */
    async function load(): Promise<void> {
      if (controller.signal.aborted) return;
      try {
        const r = await fetch(path, { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]) });
        if (controller.signal.aborted || revoked(r.status)) return;
        if (!r.ok) throw new Error(await responseMessage(r));
        const data: Snapshot = await r.json();
        if (controller.signal.aborted) return;
        setMessage("");
        setSnapshot(current => applyPoll(current, data));
      } catch (e) {
        if (controller.signal.aborted) return;
        setMessage(e instanceof Error && e.name === "Error" ? e.message : "暂时无法读取监控，请检查连接。");
      } finally {
        if (!controller.signal.aborted) {
          setBusy(false);
          timer = setTimeout(load, 30000);
        }
      }
    }
    // 跳过严格模式挂载检查中已被清理的首次请求。
    queueMicrotask(() => void load());
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, refresh, revoked, locked]);

  /** HttpOnly 会话由服务端签发。访问码只在提交过程中存在。 */
  async function unlock(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget;
    const accessKey = new FormData(form).get("accessKey");
    form.reset();
    setMessage("");
    setBusy(true);
    try {
      const r = await fetch(sessionPath, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessKey }), signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) { setMessage(await responseMessage(r)); setBusy(false); return; }
      setLocked(false);
    } catch {
      setMessage("暂时无法验证访问码。");
      setBusy(false);
    }
  }

  /** 仅提交用户可编辑的布局字段。版本冲突时由视频墙保留草稿和错误提示。 */
  async function save({ version, layout, order }: MonitorLayoutInput): Promise<boolean> {
    const signal = session.current?.signal;
    if (!signal || signal.aborted) return false;
    let r: Response;
    try {
      r = await fetch(path, { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version, layout, order }), signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
    } catch { throw new Error("保存失败，请检查与门店服务的连接。"); }
    if (signal.aborted || revoked(r.status)) return false;
    if (!r.ok) throw new Error(await responseMessage(r));
    const data: Snapshot = await r.json();
    if (signal.aborted) return false;
    setMessage("");
    setSnapshot(current => current && applyPoll(current, data));
    return true;
  }

  /** 只向本店提交展示偏好。锁定后即使服务端已处理完也不再恢复页面。 */
  async function saveTree(tree: MonitorTree): Promise<void> {
    if (!shopId) throw new Error("请选择单个门店管理设备。");
    const signal = session.current?.signal;
    if (!signal || signal.aborted) return;
    let response: Response;
    try {
      response = await fetch(path + "/tree", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(tree),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      });
    } catch { throw new Error("设备设置保存失败，请检查与门店服务的连接。"); }
    if (signal.aborted || revoked(response.status)) return;
    if (!response.ok) {
      if (response.status === 409) setRefresh(n => n + 1);
      throw new Error(await responseMessage(response));
    }
    const data: { tree: MonitorTree } = await response.json();
    if (!signal.aborted) setSnapshot(current => current && current.tree.version <= data.tree.version
      ? { ...current, tree: data.tree } : current);
  }

  const prompt = <section className={styles.prompt}>
    {locked ? <>
      <ShieldCheck size={34} aria-hidden />
      <h2>解锁门店监控</h2>
      <p>请输入监控访问码，解锁后 8 小时内有效。</p>
      <form onSubmit={unlock} className={styles.choices}>
        <input type="password" name="accessKey" autoComplete="off" aria-label="监控访问码" placeholder="监控访问码" required maxLength={128} />
        <button type="submit" className="b-button-primary" disabled={busy}>{busy ? "验证中" : "解锁"}</button>
      </form>
      {message && <p role="alert">{message}</p>}
    </> : busy ? <p role="status">正在读取监控…</p> : <>
      <VideoOff size={30} aria-hidden />
      <h2>暂时无法查看监控</h2>
      <p role="alert">{message}</p>
      <button className="b-button-secondary" onClick={() => setRefresh(n => n + 1)}>重新连接</button>
    </>}
  </section>;

  // 校验中断时保留布局草稿，卸载视频与结果订阅。所有状态沿用同一套门店标题。
  return <>
    {(!snapshot || message) && <>
      <MonitorHeading shopId={shopId} shops={shops} />
      {prompt}
      {snapshot && <p role="status">预览已暂停，正在自动重试。</p>}
    </>}
    {snapshot && <MonitorWall shopId={shopId} shops={shops} {...snapshot} paused={!!message}
      initialCamera={initialCamera} initialEdit={initialEdit} onSave={save} onSaveTree={saveTree} onLocked={lock} />}
  </>;
}
