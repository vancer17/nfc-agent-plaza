/** 到店评价的任务完成与最后观察步骤，未覆盖的历史周期显示为未采集。 */
import Link from "next/link";
import type { B1Evidence } from "@/domain/b1/evidence";
import { diagnosisTimeFormat } from "@/domain/b1/evidence";
import { TASK_STEP_LABEL, type FunnelPeriod, type TaskStep } from "@/domain/a1/task";
import styles from "./dashboard.module.css";

function coverageName(scope: FunnelPeriod["coverage"]) {
  return { full: "完整采集", partial: "部分时段", none: "未采集" }[scope];
}

export function B1FunnelPanel({ evidence, openDetailsInNewTab=false }: { evidence: B1Evidence; openDetailsInNewTab?:boolean }) {
  const detailLink=openDetailsInNewTab?{target:"_blank",rel:"noreferrer"}:{};
  const funnel = evidence.funnel;
  if (!funnel) return null;
  const periods = [
    { name: evidence.previous.label, data: funnel.previous, href: funnel.href + "&comparison=previous" },
    { name: evidence.current.label, data: funnel.current, href: funnel.href },
  ];
  return <section className={styles.funnel} aria-label="到店评价任务">
    <h3>到店评价任务</h3>
    <p>北京时间 {diagnosisTimeFormat.format(new Date(funnel.since))} 起采集。选择评分时计为开始，服务端保存草稿确认或内部反馈时计为完成。</p>
    <table className={styles.points}><thead><tr><th>周期</th><th>开始</th><th>已完成</th><th>完成率</th></tr></thead><tbody>
      {periods.map(({ name, data, href }) => <tr key={name}>
        <th scope="row">{name} · {coverageName(data.coverage)}</th>
        <td data-label="开始">{data.coverage === "none" ? "—" : data.started}</td>
        <td data-label="已完成">{data.coverage === "none" ? "—" : data.completed}</td>
        <td data-label="完成率">{data.coverage === "none" ? "—" :
          <Link className={styles.pointCount} href={href} {...detailLink}>{data.rate === null ? "暂无分母" : data.rate + "%"}</Link>}</td>
      </tr>)}</tbody></table>
    {funnel.current.started > 0 && <p>{funnel.current.pending} 次尚在 {funnel.idleMinutes} 分钟观察期内；
      {funnel.current.idle} 次超过观察时长且尚未提交。</p>}
    {Object.entries(funnel.current.lastSteps).map(([step, count]) => <Link className={styles.stageLink}
      key={step} href={funnel.href + "&stage=" + step} {...detailLink}>最后记录在「{TASK_STEP_LABEL[step as TaskStep]}」 · {count} 次</Link>)}
  </section>;
}
