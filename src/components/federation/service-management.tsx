/** 系统管理下的本机服务开关。未收到启用回执前不提供互联入口。 */
"use client";

import { ArrowUpRight, Network, RefreshCw, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useLocalService } from "./navigation-sync";
import { useState, type JSX } from "react";
import { isEnabled, NOTICE, noticeVersion, reason, serviceStatus } from "@/domain/federation";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { MERCHANT_ROUTES } from "@/components/merchant-shell/navigation-items";
import { localTime, send } from "./client";
import { Dialog } from "./dialog";
import styles from "./federation.module.css";

/** 管理员的试验性服务列表。节点无法访问时不把未知状态显示为已关闭。 */
export function ServiceManagement(): JSX.Element {
  const service = useLocalService();
  const [review, setReview] = useState<number | null>(null);
  const [details, setDetails] = useState(false);
  const [accepted, setAccepted] = useState(false);
  if (!service) return <p role="alert">仅管理员可管理服务</p>;
  const { status, error, refresh, commit } = service;
  // 暂时失去状态或发生其他启停后，不能自动恢复旧的同意及确认窗口。
  if (review !== null && review !== status?.revision) setReview(null);
  const show = status && review === status.revision;
  /** 确认只适用于打开窗口时看到的状态。 */
  function open(): void { setAccepted(false); if (status) setReview(status.revision); }
  /** 放弃此次风险确认。 */
  function close(): void { setReview(null); }
  /** 只有本机节点确认后才能更新管理卡片和跨标签导航。 */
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
    commit(data);
  }

  return <div className={"b-workspace-page " + styles.page}>
    <MerchantPageHeader title="服务管理">
      <button type="button" onClick={refresh} disabled={!status && !error}><RefreshCw size={15} />刷新</button>
    </MerchantPageHeader>
    <section className={styles.panel}>
      <div className={styles.heading}>
        <div className={styles.row}>
          <span className={styles.icon}><Network size={23} /></span>
          <h2>门店互联</h2><span className={styles.warning}>试验性</span>
        </div>
        <div className={styles.row}>
          <span className={status?.enabled ? styles.good : styles.subtle}>
            {status ? status.enabled ? "已启用" : "已关闭" : error ? "无法核实" : "读取中…"}
          </span>
          <button type="button" role="switch" aria-checked={status?.enabled ?? false}
            aria-label={status?.enabled ? "关闭门店互联" : "启用门店互联"} disabled={!status} onClick={open}
            className={styles.toggle} />
        </div>
      </div>
      <p>与同一经营主体下的其他门店配对，按授权共享或接收最近一个完整时段的进店次数。每个时段为五分钟。启用后仍须双方确认才能共享。</p>
      <div className={styles.row}>
        <ShieldCheck size={16} /><span>仅管理员可用</span><span>·</span><span>加密直连</span><span>·</span><span>只读摘要</span>
      </div>
      <div className={styles.bottom}>
        <span>依赖第三方信令服务，网络受限或额度不足时可能无法连接。</span>
        <button type="button" onClick={/** 阅读说明无需改变开关。 */ (): void => setDetails(true)}>查看风险告知</button>
      </div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {status?.acceptedVersion && status.acceptedVersion !== noticeVersion && <p className={styles.note}>
        风险告知已更新，旧版确认已失效。请{status.enabled && "关闭后"}重新启用并确认。
      </p>}
      {status?.problem && <p className={styles.note}>{reason(status.problem)}</p>}
      {status && isEnabled(status) && <div className={styles.bottom}>
        <span>{status.acceptedAt && "已于 " + localTime(status.acceptedAt) + "（北京时间）确认风险告知"}</span>
        <Link prefetch={false} href={MERCHANT_ROUTES.FEDERATION}>前往门店互联<ArrowUpRight size={15} /></Link>
      </div>}
    </section>
    {details && <Dialog title="门店互联服务使用说明及风险告知" close={/** 返回设置。 */ (): void => setDetails(false)}>
      <Notice />
    </Dialog>}
    {show && status && <Dialog title={status.enabled ? "关闭门店互联" : "启用门店互联前请确认"}
      close={close} submit={toggle} label={status.enabled ? "确认关闭" : "同意并启用"} danger={status.enabled}
      password={!status.enabled} disabled={!status.enabled && !accepted}>
      {status.enabled ? <p>立即断开本机互联，停止共享和接收数据，取消未完成的邀请。重新启用后需单独恢复授权。本地监控和客流分析不受影响。</p>
        : <>
          <Notice />
          <label className={styles.check}><input type="checkbox" required checked={accepted}
            onChange={/** 必须由操作者主动勾选。 */ (event): void => setAccepted(event.target.checked)} />
            我已阅读并理解上述风险，同意启用门店互联</label>
        </>}
    </Dialog>}
  </div>;
}

/** 只读说明与启用前的确认采用完全一致的版本和正文。 */
function Notice(): JSX.Element {
  return <>
    <h3>试验性服务风险告知 · 版本 {noticeVersion}</h3>
    {NOTICE.map(/** 首句突出实际风险，其余文字保留完整。 */ (line): JSX.Element => {
      const first = line.indexOf("。") + 1;
      return <p key={line}><strong>{line.slice(0, first)}</strong>{line.slice(first)}</p>;
    })}
  </>;
}
