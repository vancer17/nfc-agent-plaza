/** 标定复核、影响说明与发布确认。密码仅在本次提交时读取，关闭窗口即清空。 */
import { useEffect, useRef, useState, type FormEvent, type JSX } from "react";
import { CheckCircle2, Clock3, History, ShieldCheck, X } from "lucide-react";
import type { Geometry, Job, Preview } from "@/domain/calibration";
import { changes } from "./drawing";
import styles from "./editor.module.css";

/** 展示本机服务返回的毫秒时刻，跨日发布保留日期。 */
export function clock(ms: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false,
  }).format(ms);
}

const phases = {
  /** 已收到授权，未开始停服。 */
  queued: "等待切换",
  /** 正在受控停稳及替换。 */
  switching: "正在切换计划",
  /** 新版需要首个有效秒。 */
  waiting: "等待有效观测",
  /** 已通过真实运行回读。 */
  active: "已生效",
  /** 原本没有启用分析。 */
  inactive: "已写入，待分析启用",
  /** 发布控制器判定失败。 */
  failed: "切换失败，待处理",
  /** 执行前重新核对未通过。 */
  cancelled: "发布已取消",
};

/** 可在刷新任务后恢复进度，页面不自行推定已上线。 */
export function JobNotice({ job }: { job: Job }): JSX.Element {
  return <div role="status" className={styles.notice} data-alert={job.state === "failed" || job.state === "cancelled"}>
    <b><span>{phases[job.state]}</span> · 修订 {job.revision}</b>
    <p>{job.message}</p>
    {!!job.effectiveAt && <p>生效时刻 {clock(job.effectiveAt)}（北京时间）</p>}
  </div>;
}

/** 发布前后都展示同一份整计划影响。 */
function Impact({ report }: { report: Preview }): JSX.Element {
  return <>
    <p><Clock3 size={15} /> 预计 {clock(report.effectiveAt)} 切换（北京时间）</p>
    <p>本次切换涉及同一计划的 {report.channels} 路，采集保持运行。</p>
    {report.sharedRisk && <p className={styles.warning}>已有客流共享可能失效，需在「门店管理 → 客流共享」重新核准配对。</p>}
    {report.warnings.map(/** 服务端已根据整份计划核验风险。 */ (warning, i): JSX.Element =>
      <p key={i} className={styles.warning}>{warning}</p>)}
  </>;
}

/** 复核阶段对比草稿与当前正式版本，不将本地差异当成服务端预检。 */
interface ReviewProps {
  before: Geometry;
  after: Geometry;
  preview: Preview | null;
  rollback?: () => void;
}

/** 汇总变化和待确认的整计划影响，回退只载入草稿。 */
export function Review({ before, after, preview, rollback }: ReviewProps): JSX.Element {
  const diff = changes(before, after);
  return <>
    <h2>与当前规则对比</h2>
    {diff.length ? <ul className={styles.diff}>{diff.map(/** 一项对应一组修改。 */ (name): JSX.Element =>
      <li key={name}>{name}</li>)}</ul> : <p>几何规则与当前版本一致。</p>}
    {rollback && <button type="button" onClick={rollback}><History size={16} />载入上一版几何</button>}
    {preview ? <>
      <h2><CheckCircle2 size={18} />预检通过</h2>
      {preview.changed ? <>
        <strong>候选修订 {preview.revision}</strong>
        <Impact report={preview} />
      </> : <p>未发现可发布的变更，保留当前修订。</p>}
    </> : <p>保存草稿后进行整计划预检。预检只核对几何和变更影响，实际计数效果需单独验证。</p>}
  </>;
}

/** 发布确认只用于已提交且校验相同的版本。 */
interface ApprovalProps {
  report: Preview;
  maintenance: boolean;
  busy: boolean;
  close: () => void;
  publish: (password: string) => Promise<boolean>;
}

/** 管理员逐次核对影响并验证本人密码，失败后保留提示，口令不回显。 */
export function Approval({ report, maintenance, busy, close, publish }: ApprovalProps): JSX.Element {
  const ref = useRef<HTMLDialogElement>(null);
  const [confirmed, confirm] = useState(false);
  useEffect(/** 使用浏览器原生焦点陷阱，卸载时归还焦点。 */ (): (() => void) => {
    const dialog = ref.current!;
    dialog.showModal();
    return /** 授权失效后清空表单。 */ (): void => dialog.close();
  }, []);
  /** 只在主动确认时读取表单，校验请求结束前不接受重复点击。 */
  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || !confirmed) return;
    const field = event.currentTarget.elements.namedItem("password");
    if (!(field instanceof HTMLInputElement)) return;
    const password = field.value;
    field.value = "";
    await publish(password);
    close();
  }
  return <dialog ref={ref} className={styles.dialog} aria-label="核准发布"
    onCancel={/** 提交过程中禁止重复提交或隐式取消。 */ (event): void => { event.preventDefault(); if (!busy) close(); }}>
    <form onSubmit={submit} autoComplete="off">
      <div className={styles.row}><ShieldCheck size={21} /><h2>核准发布 · 修订 {report.revision}</h2>
        <span className={styles.grow} /><button type="button" aria-label="关闭确认" disabled={busy} onClick={close}><X size={17} /></button>
      </div>
      <Impact report={report} />
      <label className={styles.check}><input type="checkbox" required checked={confirmed} disabled={busy}
        onChange={/** 必须由本次发布人显式确认。 */ (event): void => confirm(event.target.checked)} />
        我已核对{maintenance ? "移动后的新视角、遮挡、" : "机位、遮挡、"}统计规则和整计划影响</label>
      <label>当前管理员密码<input type="password" name="password" required maxLength={128} autoComplete="current-password" disabled={busy} /></label>
      <div className={styles.row}>
        <span className={styles.grow} />
        <button type="button" onClick={close} disabled={busy}>取消</button>
        <button type="submit" className={styles.primary} disabled={busy || !confirmed}>确认发布</button>
      </div>
    </form>
  </dialog>;
}
