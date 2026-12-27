/** 经营总览的匿名会员卡：首次入会与当前偏好分别统计，并可逐条核对。 */
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import type { MemberRecord } from "@/server/a3/members";
import type { ShopConfig } from "@/domain/shops";
import { memberDetails, memberMetrics, memberUrl, type MemberQuery } from "./member-metrics";
import { EmptyState, ManageEntriesLink } from "./store-empty";
import styles from "./dashboard.module.css";
import memberStyles from "./member-panel.module.css";

const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});
const dayFormat = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric" });
const PAGE_SIZE = 20;

interface MemberPanelProps {
  shops: ShopConfig[];
  selectedShop?: string;
  records: MemberRecord[];
  query: MemberQuery;
  now: Date;
}

/** 数字链接直接打开构成分子的明细。零值以文本显示。 */
function CountLink({ count, href, label }: { count: number; href: string; label: string }) {
  return count > 0
    ? <Link href={href} aria-label={label + "，查看 " + count + " 张卡"}>{count} 张</Link>
    : <strong>0 张</strong>;
}

/** 按所选门店展示匿名会员卡，区分新卡首次偏好与全部卡当前偏好。 */
export function MemberPanel({ shops, selectedShop, records, query, now }: MemberPanelProps) {
  const metrics = memberMetrics(records, now);
  const detail = memberDetails(metrics, query);
  const names = new Map(shops.map(shop => [shop.merchant.id, shop.merchant.name]));
  const mergedQuery = { memberScope: query.memberScope, preference: query.preference, point: query.point };
  const pageCount = Math.max(1, Math.ceil((detail?.records.length ?? 0) / PAGE_SIZE));
  const pageNumber = Math.min(pageCount, Math.max(1, Number.parseInt(query.memberPage ?? "1", 10) || 1));
  const detailRows = detail?.records.slice((pageNumber - 1) * PAGE_SIZE, pageNumber * PAGE_SIZE) ?? [];
  const topPreference = metrics.weeklyPreferences[0];

  return <section id="member-preferences" aria-labelledby="member-panel-heading" className={styles.panel}>
    <div className={styles.panelHead}><h2 id="member-panel-heading">会员偏好</h2>
      <span className={memberStyles.period}>本周 · {dayFormat.format(metrics.start)}至{dayFormat.format(now)}</span>
    </div>
    {records.length > 0 ? <div className={memberStyles.body}>
      <p className={memberStyles.summary}>本周新开匿名会员卡 <CountLink count={metrics.joined.length} href={memberUrl(selectedShop, { memberScope: "joined" })} label="本周新增匿名会员卡" />
        {metrics.joined.length > 0 && <>，自报每周至少到店一次的有 <CountLink count={metrics.weekly.length}
          href={memberUrl(selectedShop, { memberScope: "weekly" })} label="入会时自报每周到店" /></>}
        {topPreference && <>，其中
          <CountLink count={topPreference[1]} href={memberUrl(selectedShop, { memberScope: "weeklyPreference", preference: topPreference[0] })}
            label={"入会时自报每周到店并选择" + topPreference[0]} /> 选择「{topPreference[0]}」</>}。
      </p>
      <p className={memberStyles.caption}>按匿名卡统计，未按顾客去重。</p>
      <div className={memberStyles.distribution}><h3>当前偏好</h3>
        <span className={memberStyles.period}>全部 {records.length} 张卡 · 按最近确认的选择</span></div>
      <ul className={memberStyles.choices}>{metrics.currentPreferences.map(([label, count]) => <li key={label}>
        <Link href={memberUrl(selectedShop, { memberScope: "current", preference: label })}>
          <span>{label}</span><strong>{count} 张</strong><ChevronRight size={13} aria-hidden="true" />
        </Link>
      </li>)}</ul>
    </div> : <EmptyState title="暂无匿名会员卡">
      {selectedShop && <ManageEntriesLink shopId={selectedShop} label="管理入会入口" />}
    </EmptyState>}
    {detail && <section id="member-records" aria-labelledby="member-records-title" className={memberStyles.details}>
      <div className={memberStyles.detailHead}><h3 id="member-records-title">会员卡明细</h3>
        <Link href={memberUrl(selectedShop)}>收起明细</Link></div>
      <p className={memberStyles.caption}>{detail.title} · {detail.records.length} 张</p>
      {detailRows.length > 0 ? <ol className={memberStyles.records}>{detailRows.map(record => <li key={record.id}>
        <div className={memberStyles.line}><strong>{names.get(record.shopId)} · {record.pointLabel}</strong>
          <time dateTime={record.joinedAt}>{timeFormat.format(new Date(record.joinedAt))} 入会</time></div>
        <dl><dt>首次答案</dt><dd>{record.first.frequency.label} · {record.first.preference.label}</dd>
          <dt>当前答案</dt><dd>{record.current.frequency.label} · {record.current.preference.label}</dd></dl>
        <details className={memberStyles.evidence}><summary>查看标签依据</summary>
          <dl><dt>匿名卡号</dt><dd>{record.id}</dd>
            <dt>首次标签</dt><dd>{record.first.frequency.tag} · {record.first.preference.tag}</dd>
            <dt>首次规则</dt><dd>{record.first.ruleVersion}</dd>
            <dt>当前标签</dt><dd>{record.current.frequency.tag} · {record.current.preference.tag}</dd>
            <dt>当前规则</dt><dd>{record.current.ruleVersion}</dd>
            <dt>最近确认</dt><dd><time dateTime={record.updatedAt}>{timeFormat.format(new Date(record.updatedAt))}</time></dd></dl>
        </details>
      </li>)}</ol> : <p className={memberStyles.caption}>当前筛选下暂无记录。</p>}
      {pageCount > 1 && <nav className={memberStyles.pager} aria-label="会员卡明细翻页">
        {pageNumber > 1 && <Link href={memberUrl(selectedShop, { ...mergedQuery, memberPage: String(pageNumber - 1) })}>上一页</Link>}
        <span>第 {pageNumber} / {pageCount} 页</span>
        {pageNumber < pageCount && <Link href={memberUrl(selectedShop, { ...mergedQuery, memberPage: String(pageNumber + 1) })}>下一页</Link>}
      </nav>}
    </section>}
  </section>;
}
