/** 到店评价开始访问、最后一步与服务端提交记录的周期下钻。 */
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ShopConfig } from "@/domain/shops";
import { diagnosisTimeFormat, diagnosisWindows } from "@/domain/b1/evidence";
import { evidencePeriods } from "@/domain/b1/evidence-sources";
import { TASK_STEP_LABEL, TASK_SOURCE_LABEL } from "@/domain/a1/task";
import { IDLE_MINUTES, readA1FunnelRows } from "@/server/shops/a1-funnel";
import type { B1DrillQuery } from "./b1-detail";
import { MerchantPageHeader } from "./page-header";
import styles from "./dashboard.module.css";
import memberStyles from "./member-panel.module.css";

export function B1FunnelDetail({ shop, query }: { shop: ShopConfig; query: B1DrillQuery }) {
  const { period, asOf, comparison, stage } = query;
  if ((period !== "week" && period !== "lastWeek") || !asOf || (stage && !Object.hasOwn(TASK_STEP_LABEL,stage))) notFound();
  const date = new Date(asOf);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== asOf || date > new Date()) notFound();
  const prior = comparison === "previous";
  const labels = evidencePeriods(period);
  const window = diagnosisWindows(period,date)[prior ? "previous" : "current"];
  const { records, since, summary } = readA1FunnelRows(shop.merchant.id,window);
  const selected = stage ? records.filter(row => row.idle && row.step === stage) : records;
  const back = new URLSearchParams({ shop: shop.merchant.id, period, asOf });
  const href = "/merchant/touchpoints?" + back.toString() + "&funnel=a1" + (stage ? "&stage=" + stage : "");
  const size = 40;
  const pageCount = Math.max(1,Math.ceil(selected.length / size));
  const page = Math.min(pageCount,Math.max(1, Number.parseInt(query.page ?? "1",10) || 1));
  const format = (at: string) => diagnosisTimeFormat.format(new Date(at));
  return <div className="b-workspace-page">
    <MerchantPageHeader title="评价任务明细"><Link href={"/agents/operation-diagnosis?" + back}>返回经营诊断</Link></MerchantPageHeader>
    <section className={styles.panel}>
      <div className={styles.panelHead}><h2>{shop.merchant.name} · {stage ? "最后操作" : "到店评价"}</h2>
        <span>{prior ? labels.previous : labels.current}</span></div>
      <p className={styles.record}>北京时间 {format(window.start)} 至 {format(window.end)}。
        {summary.coverage==="partial" && <>仅统计 {format(since)} 之后的记录。</>}
        {summary.coverage === "none" ? "此周期尚未采集。" :
        (stage ? "最后记录在「" + TASK_STEP_LABEL[stage as keyof typeof TASK_STEP_LABEL] + "」且未提交，共 " + selected.length + " 次。" :
        "开始 " + summary.started + " 次，已提交 " + summary.completed + " 次。")}</p>
      <nav className={styles.filters} aria-label="任务统计周期">
        <Link aria-current={!prior ? "page" : undefined} href={href}>{labels.current}</Link>
        <Link aria-current={prior ? "page" : undefined} href={href + "&comparison=previous"}>{labels.previous}</Link>
      </nav>
      {selected.length ? <ol className={memberStyles.records}>
        {selected.slice((page - 1) * size,page * size).map((row,index) => <li key={index}>
          <div className={memberStyles.line}><strong>{row.pointLabel} · {TASK_SOURCE_LABEL[row.origin]}</strong>
            <time dateTime={row.started}>{format(row.started)} 开始</time></div>
          <dl><dt>初始步骤</dt><dd>{row.firstStep === "details" ? "填写到店体验" : "填写内部反馈"}</dd>
            <dt>最后步骤</dt><dd>{TASK_STEP_LABEL[row.step]} · {format(row.observed)}</dd>
            <dt>提交状态</dt><dd>{row.completedAt ? format(row.completedAt) + " 已完成" : row.idle ? "超过 " + IDLE_MINUTES + " 分钟未更新" : "观察中"}</dd></dl>
        </li>)}
      </ol> : <div className={styles.empty}>当前范围没有可查看的任务记录。</div>}
      {pageCount > 1 && <nav className={memberStyles.pager} aria-label="任务明细翻页">
        {page > 1 && <Link href={href + (prior ? "&comparison=previous" : "") + "&page=" + (page - 1)}>上一页</Link>}
        <span>{page} / {pageCount}</span>
        {page < pageCount && <Link href={href + (prior ? "&comparison=previous" : "") + "&page=" + (page + 1)}>下一页</Link>}
      </nav>}
    </section>
  </div>;
}
