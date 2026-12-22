/** 工作台单店监控入口。负责监控解锁、读取和保存配置，定期检查权限和其他终端的配置更新。 */
"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { LockKeyhole, ShieldCheck, VideoOff } from "lucide-react";
import type { MonitorConfig, MonitorSource } from "@/domain/monitor";
import { DeviceManager } from "./device-manager";
import { MonitorWall } from "./monitor-wall";
import styles from "./monitor-console.module.css";

/** 单店监控接口只返回源别名和机位布局。 */
type Snapshot = { config: MonitorConfig; sources: MonitorSource[] };
/** 视频墙标记最近一次可见变更是否来自轮询。 */
type Preview = Snapshot & { updated?: boolean };
/** 弹窗固定打开时的版本与布局，避免轮询把未保存的草稿套在新版本上。 */
type Editing = { config: MonitorConfig; saveLayout: boolean };
const sessionPath = "/api/merchant/monitor-session";

/** 旧轮询不可回退已保存的版本。同版本也需检查边缘设备上的授权源是否变化。 */
function applyPoll(current: Preview | null, next: Snapshot): Preview {
  if (!current) return next;
  if (current.config.version > next.config.version ||
      (current.config.version === next.config.version && JSON.stringify(current.sources) === JSON.stringify(next.sources))) {
    return current;
  }
  return { ...next, updated: true };
}

/** 只展示应用接口的业务错误，避免输出网关原始响应。 */
async function responseMessage(response: Response): Promise<string> {
  const data = await response.json().catch(() => null);
  return typeof data?.error === "string" ? data.error : "监控服务暂不可用。";
}

/** 同一组件仅服务一个 shopId。网页离开或锁定后不保留播放器及访问码。 */
export function MonitorConsole({ shopId }: { shopId: string }) {
  const path = "/api/merchant/shops/" + encodeURIComponent(shopId) + "/monitor";
  const [snapshot, setSnapshot] = useState<Preview | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  const [locked, setLocked] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [refresh, setRefresh] = useState(0);
  const session = useRef<AbortController | null>(null);

  /** 立即中止读写、卸载视频并销毁草稿。门店已不可管理时不能靠重新解锁恢复。 */
  const lock = useCallback((shopMissing = false): void => {
    session.current?.abort();
    setLocked(!shopMissing);
    setSnapshot(null);
    setEditing(null);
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
        setMessage(e instanceof Error && e.name === "Error" ? e.message : "暂时无法读取本店监控，请检查连接。");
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

  /** 锁定时先释放浏览器连接，再使当前会话失效。 */
  async function logout(): Promise<void> {
    lock();
    setBusy(true);
    try {
      const r = await fetch(sessionPath, { method: "DELETE", signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error();
    } catch {
      setMessage("已停止本页预览，未能清除会话，请重试锁定或清除站点数据。");
    } finally { setBusy(false); }
  }

  /** 设备与布局共用版本号，发生冲突时由调用方保留草稿和错误提示。 */
  async function save(config: MonitorConfig): Promise<boolean> {
    const signal = session.current?.signal;
    if (!signal || signal.aborted) return false;
    let r: Response;
    try {
      r = await fetch(path, { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config), signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
    } catch { throw new Error("保存失败，请检查与门店服务的连接。"); }
    if (signal.aborted || revoked(r.status)) return false;
    if (!r.ok) throw new Error(await responseMessage(r));
    const data: Snapshot = await r.json();
    if (signal.aborted) return false;
    setMessage("");
    setSnapshot(current => current && current.config.version > data.config.version ? current : data);
    return true;
  }

  /** 打开时一并保留视频墙尚未保存的布局和分屏顺序。 */
  function manage(config: MonitorConfig, saveLayout: boolean): void {
    setEditing({ config, saveLayout });
  }

  const prompt = <section className={styles.prompt}>
    {locked ? <>
      <ShieldCheck size={34} aria-hidden />
      <h2>解锁门店监控</h2>
      <p>请输入边缘设备的监控访问码，本次解锁有效期为 8 小时。</p>
      <form onSubmit={unlock} className={styles.choices}>
        <input type="password" name="accessKey" autoComplete="off" aria-label="监控访问码" placeholder="监控访问码" required maxLength={128} />
        <button type="submit" className="b-button-primary" disabled={busy}>{busy ? "验证中" : "解锁"}</button>
      </form>
      {message && <p role="alert">{message}</p>}
    </> : busy ? <p role="status">正在读取本店监控…</p> : <>
      <VideoOff size={30} aria-hidden />
      <h2>暂时无法查看监控</h2>
      <p role="alert">{message}</p>
      <p>门店 ID　<code>{shopId}</code></p>
      <button className="b-button-secondary" onClick={() => setRefresh(n => n + 1)}>重新连接</button>
    </>}
  </section>;

  if (locked || !snapshot) return prompt;
  return <div className={styles.console}>
    {message ? prompt : <MonitorWall shopId={shopId} {...snapshot} onManage={manage} onSave={save} onLocked={lock} />}
    <div className={styles.bottom}>
      <span role="status">{message ? "预览已暂停，30 秒后自动重试。" :
        snapshot.updated ? "机位配置已更新，已重新载入。" : "实时预览 · 本机不录像"}</span>
      <button onClick={logout}><LockKeyhole size={14} aria-hidden />锁定监控</button>
    </div>
    {editing && <DeviceManager {...editing} sources={snapshot.sources} onSave={save} onClose={() => setEditing(null)} />}
  </div>;
}
