/** 从诊断进入的门店证据筛选。保留诊断截止时刻与比较周期，可逐条核对。 */
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ShopConfig } from "@/domain/shops";
import { diagnosisTimeFormat } from "@/domain/b1/evidence";
import { evidencePeriods } from "@/domain/b1/evidence-sources";
import { b1EvidenceView, readB1Detail } from "@/server/b1/evidence";
import { FeedbackRecords } from "./feedback-records";
import { MerchantPageHeader } from "./page-header";
import styles from "./dashboard.module.css";
import memberStyles from "./member-panel.module.css";

export interface B1DrillQuery { b1Fact?: string; period?: string; asOf?: string; comparison?: string; page?: string; funnel?: string; stage?: string }

export function B1EvidenceDetail({ shop, view, query }: {
  shop: ShopConfig; view: "overview" | "touchpoints" | "reviews"; query: B1DrillQuery;
}) {
  const { period, asOf, b1Fact, comparison } = query;
  if (!b1Fact || !asOf || (period !== "week" && period !== "lastWeek")) notFound();
  const date = new Date(asOf);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== asOf || date > new Date()) notFound();
  const prior = comparison === "previous";
  const labels = evidencePeriods(period);
  const detail = readB1Detail(shop, period, date, b1Fact, prior);
  if (!detail || b1EvidenceView(detail.fact.kind) !== view) notFound();
  const { fact, window, records } = detail;
  const title = view === "reviews" ? "顾客反馈" : view === "touchpoints" ? "数据触点" : "会员入会明细";
  const size = 40;
  const pageCount = Math.max(1, Math.ceil(records.length / size));
  const page = Math.min(pageCount, Math.max(1, Number.parseInt(query.page || "1", 10) || 1));
  const visible = records.slice((page - 1) * size, page * size);
  const chosen = fact.href + (prior ? "&comparison=previous" : "");
  const feedbacks = visible.flatMap(row => row.source === "feedback" ? [{
    ...row.record, displayTime: diagnosisTimeFormat.format(new Date(row.record.submitted)),
  }] : []);
  const visits = visible.flatMap(row => row.source === "visits" ? [row.record] : []);
  const members = visible.flatMap(row => row.source === "members" ? [row.record] : []);
  const back = new URLSearchParams({ shop: shop.merchant.id, period, asOf });
  return <div className="b-workspace-page">
    <MerchantPageHeader title={title}>
      <Link className="b-button-secondary" href={"/agents/operation-diagnosis?" + back}>返回经营诊断</Link>
    </MerchantPageHeader>
    <section className={styles.panel} aria-labelledby="b1-detail-title">
      <div className={styles.panelHead}><h2 id="b1-detail-title">{fact.label}</h2>
        <strong>{prior ? fact.previous : fact.value} {fact.unit}</strong></div>
      <div className={styles.record}><p>{shop.merchant.name} · {prior ? labels.previous : labels.current}</p>
        <p className={styles.meta}>北京时间 {diagnosisTimeFormat.format(new Date(window.start))} 至 {diagnosisTimeFormat.format(new Date(window.end))}</p>
      </div>
      <nav className={styles.filters} aria-label="证据周期">
        <Link href={fact.href} aria-current={!prior ? "page" : undefined}>{labels.current} <span>{fact.value} {fact.unit}</span></Link>
        <Link href={fact.href + "&comparison=previous"} aria-current={prior ? "page" : undefined}>{labels.previous} <span>{fact.previous} {fact.unit}</span></Link>
      </nav>
      {feedbacks.length > 0 && <FeedbackRecords key={chosen} feedbacks={feedbacks} />}
      {visits.length > 0 && <table className={styles.points}><thead><tr><th>点位名称</th><th>北京时段</th><th>点位访问次数</th></tr></thead>
        <tbody>{visits.map(row => <tr key={JSON.stringify([row.cardId, row.pointLabel, row.hour])}>
          <th scope="row">{row.pointLabel}</th>
          <td data-label="北京时段">{row.hour} 时至 {row.hour} 时 59 分</td>
          <td data-label="点位访问次数">{row.count} 次</td></tr>)}</tbody></table>}
      {members.length > 0 && <ol className={memberStyles.records}>{members.map(member => <li key={member.id}>
        <div className={memberStyles.line}><strong>{member.pointLabel}</strong><time dateTime={member.joinedAt}>
          {diagnosisTimeFormat.format(new Date(member.joinedAt))} 入会</time></div>
        <dl><dt>首次选择</dt><dd>{member.first.frequency.label} · {member.first.preference.label}</dd></dl>
      </li>)}</ol>}
      {!records.length && <div className={styles.empty}>此周期没有符合条件的记录。</div>}
      {pageCount > 1 && <nav className={memberStyles.pager} aria-label="证据明细翻页">
        {page > 1 && <Link href={chosen + "&page=" + (page - 1)}>上一页</Link>}
        <span>第 {page} / {pageCount} 页</span>
        {page < pageCount && <Link href={chosen + "&page=" + (page + 1)}>下一页</Link>}
      </nav>}
    </section>
  </div>;
}
