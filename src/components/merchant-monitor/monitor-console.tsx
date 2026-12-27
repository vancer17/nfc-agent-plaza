/** 门店会话与同步。设备树和分屏各自维护版本，媒体来源由边缘服务提供。 */
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Plus, VideoOff } from "lucide-react";
import { redirectToLogin } from "@/components/auth/session";
import type { MonitorTree } from "@/domain/monitor-tree";
import type { MonitorConfig, MonitorLayoutInput, MonitorSource } from "@/domain/monitor";
import { MonitorHeading } from "./monitor-header";
import { MonitorWall } from "./monitor-wall";
import { MonitorDevices } from "./monitor-devices";
import { storeLayoutDraft } from "./layout-draft";
import styles from "./monitor-console.module.css";

/** 设备树与分屏独立保存，共用同一份视频源清单。 */
type Snapshot = { config: MonitorConfig; sources: MonitorSource[]; tree: MonitorTree; unavailableShops?: string[] };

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

/** 同一组件仅服务一个门店范围。登录失效时立即关闭播放器及分析订阅。 */
export function MonitorConsole({ shopId, shops, initialCamera, initialEdit, draftKey }: {
  draftKey: string;
  shopId?: string;
  initialCamera?: string;
  initialEdit?: "tree" | "analytics";
  shops: { id: string; name: string }[];
}) {
  const path = shopId ? "/api/merchant/shops/" + encodeURIComponent(shopId) + "/monitor" : "/api/merchant/monitor";
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [connections, setConnections] = useState(false);
  const [missingConfig, setMissingConfig] = useState(false);
  const session = useRef<AbortController | null>(null);

  /** 只在单店范围打开视频接入，清单为空时也可由独立的接入服务核验授权。 */
  function openConnections(): void {
    if (shopId) setConnections(true);
  }

  /** 播放、标定和分析流共用同一撤权入口，过期时返回经营端登录页。 */
  const lock = useCallback((status = 401): void => {
    if (session.current?.signal.aborted) return;
    session.current?.abort();
    setConnections(false);
    setMissingConfig(false);
    storeLayoutDraft(draftKey, null);
    setSnapshot(null);
    setMessage(status === 401 ? "登录已失效，正在前往登录页。" :
      status === 403 ? "没有查看监控的权限。" : "找不到可管理的门店。");
    setBusy(false);
    if (status === 401) redirectToLogin();
  }, [draftKey]);

  /** 配置读取与写入使用同一套失效判定，门店归属变化由接口返回 404。 */
  const revoked = useCallback((status: number): boolean => {
    if (![401, 403, 404].includes(status)) return false;
    lock(status);
    return true;
  }, [lock]);

  useEffect(() => {
    const controller = new AbortController();
    session.current = controller;
    let timer: ReturnType<typeof setTimeout>;
    /** 轮询按单次请求完成时间串行调度，连接异常时停止预览并在下个周期重新校验。 */
    async function load(): Promise<void> {
      if (controller.signal.aborted) return;
      try {
        const r = await fetch(path, { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]) });
        if (controller.signal.aborted || revoked(r.status)) return;
        setMissingConfig(r.status === 503);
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
  }, [path, refresh, revoked]);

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

  /** 只向本店提交展示偏好。退出后即使服务端已处理完也不再恢复页面。 */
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
    {busy ? <p role="status">正在读取监控…</p> : <>
      <VideoOff size={30} aria-hidden />
      <h2>暂时无法查看监控</h2>
      <p role="alert">{message}</p>
      {shopId && missingConfig && <button className="b-button-primary" type="button" aria-haspopup="dialog" onClick={openConnections}>
        <Plus size={16} aria-hidden />添加设备
      </button>}
      <button className="b-button-secondary" onClick={() => setRefresh(n => n + 1)}>重新连接</button>
    </>}
  </section>;

  // 校验中断时由仍持有布局草稿的监控墙渲染切店保护，卸载视频与结果订阅。
  return <>
    {snapshot ? <MonitorWall shopId={shopId} shops={shops} {...snapshot} draftKey={draftKey} paused={!!message}
      onConnections={shopId ? openConnections : undefined}
      initialCamera={initialCamera} initialEdit={initialEdit} onSave={save} onSaveTree={saveTree} onLocked={lock} />
      : <MonitorHeading shopId={shopId} shops={shops} />}
    {(!snapshot || message) && prompt}
    {snapshot && message && <p role="status">预览已暂停，正在自动重试。</p>}
    {shopId && connections && <MonitorDevices shopId={shopId}
      shopName={shops.find(/** 只显示当前授权门店的名称。 */ (item): boolean => item.id === shopId)?.name ?? ""}
      onLocked={lock} onClose={/** 退出后不保留凭据、发现结果或预览静帧。 */ (): void => setConnections(false)}
      onChanged={/** 成功写入后主动同步，不等待下一轮清单轮询。 */ (): void => setRefresh(
        /** 连续接入时始终使用最新一次刷新。 */ (version): number => version + 1)} />}
  </>;
}
