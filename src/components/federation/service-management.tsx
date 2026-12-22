/** 门店管理内的本机互联设置。开关作用于当前经营主体的整台节点，配对另行授权。 */
"use client";

import { Network, RefreshCw, Settings2, ShieldCheck } from "lucide-react";
import { useId, useState, type JSX } from "react";
import { isEnabled, NOTICE, noticeVersion, reason, serviceStatus } from "@/domain/federation";
import { localTime, send } from "./client";
import { Dialog } from "./dialog";
import { useLocalService } from "./navigation-sync";
import styles from "./federation.module.css";

/** 仅依据本机回执提供启停操作。无状态时允许重试，不能误报已关闭。 */
export function ServiceManagement(): JSX.Element {
  const service = useLocalService();
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const [review, setReview] = useState<number | null>(null);
  const [details, setDetails] = useState(false);
  const [accepted, setAccepted] = useState(false);
  if (!service) return <p role="alert">仅管理员可管理本机互联</p>;
  const { status, error, refresh, commit } = service;
  // 暂时失去状态或发生其他启停后，不能自动恢复旧的同意及确认窗口。
  if (review !== null && review !== status?.revision) setReview(null);
  const show = status && review === status.revision;
  const ready = isEnabled(status);
  /** 确认只适用于打开窗口时看到的状态。 */
  function open(): void { setAccepted(false); if (status) setReview(status.revision); }
  /** 放弃此次风险确认。 */
  function close(): void { setReview(null); }
  /** 只有本机节点确认后才能更新设置和跨标签状态。 */
  async function toggle(currentPassword: string, key: string, signal: AbortSignal): Promise<void> {
    if (!status || (!status.enabled && !accepted)) return;
    // 浏览器提交实际阅读版本的摘要，防止管理页跨版本驻留时误同意新正文。
    const digest = status.enabled ? "" : Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(NOTICE.join("\n")))),
      /** 与本机节点采用相同的小写十六进制格式。 */ (byte): string => byte.toString(16).padStart(2, "0"),
    ).join("");
    const { data } = await send(status.enabled ? { op: "disable", key } : {
      op: "enable", key, revision: status.revision, currentPassword, digest, version: noticeVersion, accepted: true,
    }, serviceStatus, signal);
    if (signal.aborted) return;
    if (status.enabled ? data.enabled : !isEnabled(data)) throw new Error("status");
    setExpanded(false);
    commit(data);
  }

  const notice = <button type="button" onClick={/** 阅读告知不改变开关。 */ (): void => setDetails(true)}>
    <ShieldCheck size={16} aria-hidden="true" />查看风险告知
  </button>;
  return <section className={styles.panel}>
    <div className={styles.heading}>
      <div className={styles.row}>
        <h2><Network size={18} aria-hidden="true" />本机互联</h2>
        <span className={ready ? styles.good : styles.tag}>
          {status ? ready ? "已启用" : status.enabled ? "需重新确认" : "已关闭" : error ? "无法核实" : "读取中…"}
        </span>
        <span className={styles.warning}>试验性</span>
      </div>
      {status?.enabled && <button type="button" aria-expanded={expanded} aria-controls={panelId}
        onClick={/** 仅切换本机设置，不影响当前授权或摘要。 */ (): void => setExpanded(!expanded)}>
        <Settings2 size={16} aria-hidden="true" />本机互联设置
      </button>}
      {!status && error && <button type="button" onClick={refresh}><RefreshCw size={15} aria-hidden="true" />刷新</button>}
    </div>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {status?.acceptedVersion && status.acceptedVersion !== noticeVersion && <p className={styles.note}>
      风险告知已更新，旧版确认已失效。请{status.enabled && "在本机互联设置中关闭后"}重新启用并确认。
    </p>}
    {status?.problem && <p className={styles.note}>{reason(status.problem)}</p>}
    {status && !status.enabled && <>
      <p>与同一经营主体下的其他门店共享或接收单条门线最近已结束的五分钟进入人次估算。启用后仍需双方确认，才会共享数据。</p>
      <div className={styles.row}>
        <button type="button" className={styles.primary} onClick={open}>启用本机互联</button>
        {notice}
      </div>
    </>}
    {status?.enabled && <div className={styles.settings} id={panelId} hidden={!expanded}>
      {status.node && <div className={styles.row}>本机节点 <b>{status.node}</b></div>}
      {status.acceptedAt !== null && <p>已于 {localTime(status.acceptedAt)}（北京时间）确认风险告知。</p>}
      <div className={styles.bottom}>
        {notice}
        <button type="button" className={styles.remove} onClick={open}>关闭本机互联</button>
      </div>
    </div>}
    {details && <Dialog title="门店互联服务使用说明及风险告知" close={/** 返回设置。 */ (): void => setDetails(false)}>
      <Notice />
    </Dialog>}
    {show && status && <Dialog title={status.enabled ? "关闭门店互联" : "启用门店互联前请确认"}
      close={close} submit={toggle} label={status.enabled ? "确认关闭" : "同意并启用"} danger={status.enabled}
      password={!status.enabled} disabled={!status.enabled && !accepted}>
      {status.enabled ? <p>立即断开本机互联，停止本机全部共享和接收，取消未完成的邀请。已配对的门店会保留，重新启用后需单独恢复授权。本地监控和客流分析不受影响。</p>
        : <>
          <Notice />
          <label className={styles.check}><input type="checkbox" required checked={accepted}
            onChange={/** 必须由操作者主动勾选。 */ (event): void => setAccepted(event.target.checked)} />
            我已阅读并理解上述风险，同意启用门店互联</label>
        </>}
    </Dialog>}
  </section>;
}

/** 页面和互联节点均使用同一份告知及其摘要。 */
function Notice(): JSX.Element {
  return <>
    <h3>试验性服务风险告知 · 版本 {noticeVersion}</h3>
    {NOTICE.map(/** 首句突出实际风险，其余文字保留完整。 */ (line): JSX.Element => {
      const first = line.indexOf("。") + 1;
      return <p key={line}><strong>{line.slice(0, first)}</strong>{line.slice(first)}</p>;
    })}
  </>;
}
