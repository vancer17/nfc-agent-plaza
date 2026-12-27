/** 经营总览、顾客反馈和数据触点，按经营者有权访问的门店统计。 */
import type { ReactNode } from "react";
import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { ArrowRight, ClipboardCheck, MessageSquareWarning, Nfc, Tags } from "lucide-react";
import type { ShopConfig } from "@/domain/shops";
import { formatDateTime } from "@/lib/format";
import { resolveMerchantContext } from "@/server/merchant-context";
import { listOwnedShops } from "@/server/shops/store";
import { readActivity, type StoreVisit } from "@/server/shops/activity";
import { MERCHANT_ROUTES } from "@/components/merchant-shell/navigation-items";
import { B1FunnelDetail } from "./b1-funnel-detail";
import { B1EvidenceDetail, type B1DrillQuery } from "./b1-detail";
import { FeedbackRecords } from "./feedback-records";
import { MerchantPageHeader } from "./page-header";
import { ShopScopeSelect } from "./shop-scope-select";
import { resolveShopScope } from "@/domain/shop-scope";
import { readMemberRecords, type MemberRecord } from "@/server/a3/members";
import { MemberPanel } from "./member-panel";
import { memberUrl, type MemberQuery } from "./member-metrics";
import { pointActivity } from "./point-activity";
import { MetricCard } from "./metric-card";
import styles from "./dashboard.module.css";

export type DashboardQuery = MemberQuery & B1DrillQuery & { shop?: string; scope?: string; type?: string };
const views = {
  overview: { title: "经营总览", path: MERCHANT_ROUTES.OVERVIEW },
  reviews: { title: "顾客反馈", path: MERCHANT_ROUTES.REVIEWS },
  touchpoints: { title: "数据触点", path: MERCHANT_ROUTES.TOUCHPOINTS },
} as const;
type View = keyof typeof views;
type FeedbackType = "all" | "public" | "internal";
const feedbackTypes = { all: "全部", public: "已确认草稿", internal: "内部反馈" } as const;

/** 从总览和类型筛选进入反馈列表时带上当前门店。 */
function feedbackUrl(shop?: string, type: FeedbackType = "all") {
  const params = new URLSearchParams();
  if (shop) params.set("shop", shop);
  else params.set("scope", "all");
  if (type !== "all") params.set("type", type);
  return MERCHANT_ROUTES.REVIEWS + (params.size ? "?" + params.toString() : "");
}

/** 只在空状态展示与当前情形对应的操作。 */
function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return <div className={styles.empty}><strong>{title}</strong>{children}</div>;
}

/** 已移除点位只展示留存的名称和访问量，保留来源门店。 */
function TouchpointTable({ shops, visits, total, members }: {
  shops: ShopConfig[]; visits: StoreVisit[]; total: number; members: MemberRecord[];
}) {
  const rows = pointActivity(shops, visits, members);

  return <section className={styles.panel}>
    <div className={styles.panelHead}><h2 id="touchpoint-heading">各点位访问次数</h2></div>
    <p className={styles.countNote}>点位访问统计通过碰卡、扫码或链接打开页面的次数，同一次访问只计一次。访问次数和新增会员卡数均不代表实际进店人数。</p>
    {rows.length ? <table className={styles.points} aria-labelledby="touchpoint-heading">
      <thead><tr><th scope="col">点位名称</th><th scope="col">点位类型</th><th scope="col">所属门店</th><th scope="col">累计新增会员卡</th><th scope="col">点位访问次数</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <th scope="row">{row.label}{row.removed && <span className={styles.archived}>已移除的点位</span>}</th>
        <td data-label="点位类型">{row.type}</td><td data-label="所属门店">{row.shop}</td>
        <td data-label="累计新增会员卡">{row.members > 0
          ? <Link className={styles.pointCount} href={memberUrl(row.shopId, { memberScope: "point", point: row.id })}
              aria-label={row.label + "累计新增 " + row.members + " 张卡，查看明细"}>{row.members}</Link>
          : 0}</td><td data-label="点位访问次数">{row.count}</td>
      </tr>)}</tbody>
      <tfoot><tr><th scope="row" colSpan={3}>全部点位</th><td data-label="累计新增会员卡">{members.length}</td><td data-label="点位访问次数">{total}</td></tr></tfoot>
    </table> : <EmptyState title="暂无点位"><p>在门店的「应用与入口」中添加顾客可以访问的点位。</p></EmptyState>}
  </section>;
}

/** 共用当前门店范围，并为三类经营任务展示对应内容。 */
export async function StoreDashboard({ view, query: filters }: { view: View; query: DashboardQuery }) {
  const requestHeaders = await headers();
  const { owner } = resolveMerchantContext(requestHeaders);
  const shops = listOwnedShops(owner);
  const scope = resolveShopScope(filters, shops.map(s => s.merchant), requestHeaders);
  if (scope.type === "invalid" || ((filters.funnel || filters.b1Fact) && !filters.shop)) notFound();
  const query = { ...filters, shop: scope.type === "single" ? scope.shopId : undefined };
  const selected = query.shop ? shops.filter(shop => shop.merchant.id === query.shop) : shops;


  if (query.funnel) {
    if (query.funnel !== "a1" || view !== "touchpoints" || !query.shop || selected.length !== 1) notFound();
    return <B1FunnelDetail shop={selected[0]} query={query} />;
  }
  if (query.b1Fact) {
    if (!query.shop || selected.length !== 1) notFound();
    return <B1EvidenceDetail shop={selected[0]} view={view} query={query} />;
  }
  const { title, path } = views[view];
  const feedbackType = view === "reviews" && (query.type === "public" || query.type === "internal") ? query.type : "all";
  const header = <MerchantPageHeader title={title}>
    {shops.length > 0 && <ShopScopeSelect action={path} shops={shops.map(({ merchant }) => ({ id: merchant.id, name: merchant.name }))} selected={query.shop}
      feedbackType={feedbackType === "all" ? undefined : feedbackType} />}
  </MerchantPageHeader>;

  const noShops = <EmptyState title="尚未登记门店"><p>登记门店并开放顾客入口后，可在这里查看经营数据。</p>
    <Link href={MERCHANT_ROUTES.STORES}>前往门店管理<ArrowRight size={14} aria-hidden="true" /></Link>
  </EmptyState>;
  const { visits, feedbacks } = selected.length ? readActivity(selected) : { visits: [], feedbacks: [] };
  const memberRecords = selected.length && view !== "reviews" ? readMemberRecords(selected) : [];
  const total = visits.reduce((count, visit) => count + visit.count, 0);
  if (view === "touchpoints") return <div className="b-workspace-page">{header}
    {shops.length ? <TouchpointTable shops={selected} visits={visits} total={total} members={memberRecords} />
      : <section className={styles.panel}><div className={styles.panelHead}><h2>各点位访问次数</h2></div>{noShops}</section>}
  </div>;

  const confirmed = feedbacks.filter(feedback => feedback.score >= 3).length;
  const counts = { all: feedbacks.length, public: confirmed, internal: feedbacks.length - confirmed };
  const dimensions = new Map<string, number>();
  if (view === "overview") {
    for (const row of feedbacks) {
      for (const name of new Set(row.facts.map(fact => fact.dimension || fact.label))) {
        dimensions.set(name, (dimensions.get(name) ?? 0) + 1);
      }
    }
  }

  const rows = view === "overview" ? feedbacks.slice(0, 5) : feedbacks.filter(row =>
    feedbackType === "all" || (feedbackType === "internal" ? row.score < 3 : row.score >= 3));
  return <div className="b-workspace-page">{header}
    {view === "overview" && <section className={styles.metrics} aria-label="经营指标">
      <MetricCard label="点位访问次数" value={total} detail="碰卡、扫码或打开链接" icon={Nfc} tone="blue" />
      <MetricCard label="已确认草稿" value={confirmed} detail="顾客已确认的评论草稿" icon={ClipboardCheck} tone="green" />
      <MetricCard label="内部反馈" value={counts.internal} detail="仅对门店可见的反馈" icon={MessageSquareWarning} tone="amber" />
      <MetricCard label="评价维度" value={dimensions.size} detail="顾客已选择的不同维度" icon={Tags} tone="violet" />
    </section>}
    {view === "overview" && selected.length > 0 && <div>
      <Link className="b-button-secondary" href={"/agents/operation-diagnosis" +
        (query.shop ? "?" + new URLSearchParams({ shop: query.shop }) : "?scope=all")}>打开经营诊断</Link>
    </div>}
    {view === "overview" && selected.length > 0 && <MemberPanel shops={selected} selectedShop={query.shop}
      records={memberRecords} query={query} now={new Date()} />}
    <section className={styles.panel}>
      <div className={styles.panelHead}><h2>{view === "overview" ? "最近反馈" : "反馈记录"}</h2>
        {view === "overview" && feedbacks.length > 0 && <Link href={feedbackUrl(query.shop)}>
          查看全部反馈<ArrowRight size={14} aria-hidden="true" /></Link>}
      </div>
      {view === "reviews" && <nav aria-label="按反馈类型筛选" className={styles.filters}>
        {(Object.keys(feedbackTypes) as FeedbackType[]).map(key => <Link key={key}
          aria-current={feedbackType === key ? "page" : undefined} href={feedbackUrl(query.shop, key)}>
          {feedbackTypes[key]} <span>{counts[key]}</span>
        </Link>)}
      </nav>}
      {rows.length ? <FeedbackRecords key={query.shop + ":" + feedbackType}
        feedbacks={rows.map(row => ({ ...row, displayTime: formatDateTime(row.submitted) }))} />
        : !shops.length ? noShops : feedbacks.length > 0 ? <EmptyState title={"暂无" + feedbackTypes[feedbackType]}>
          <Link href={feedbackUrl(query.shop)}>查看全部类型<ArrowRight size={14} aria-hidden="true" /></Link>
        </EmptyState> : <EmptyState title="暂无反馈"><p>顾客确认评论草稿或提交内部反馈后，记录会出现在这里。</p></EmptyState>}
    </section>
    {view === "overview" && dimensions.size > 0 && <section className={styles.panel}>
      <div className={styles.panelHead}><h2>评价维度分布</h2></div>
      <dl className={styles.dimensions}>{[...dimensions].sort((a, b) => b[1] - a[1]).map(([name, count]) =>
        <div key={name}><dt>{name}</dt><dd>{count} 次</dd></div>)}</dl>
    </section>}
  </div>;
}
