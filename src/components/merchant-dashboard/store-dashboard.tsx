/** 经营总览、顾客反馈和数据触点，按经营者有权访问的门店统计。 */
import Link from "next/link";
import { feedbackKind } from "@/domain/a1/feedback-kind";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { ArrowRight, ClipboardCheck, MessageSquareWarning, Nfc, Tags } from "lucide-react";
import type { ShopConfig } from "@/domain/shops";
import { formatDateTime } from "@/lib/format";
import { requireWorkspace } from "@/server/auth/page";
import { feedbackReplyStates } from "@/server/b2/summary";
import { listOwnedShops } from "@/server/shops/store";
import { readActivity, readReviewClicks, type StoreVisit } from "@/server/shops/activity";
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
import { EmptyState, ManageEntriesLink, NoStores } from "./store-empty";
import styles from "./dashboard.module.css";

/** 经营页共用的门店、反馈和会员筛选，诊断下钻保留来源周期。 */
export type DashboardQuery = MemberQuery & B1DrillQuery & { shop?: string; scope?: string; type?: string };
const views = {
  overview: { title: "经营总览", path: MERCHANT_ROUTES.OVERVIEW },
  reviews: { title: "顾客反馈", path: MERCHANT_ROUTES.REVIEWS },
  touchpoints: { title: "数据触点", path: MERCHANT_ROUTES.TOUCHPOINTS },
} as const;
type View = keyof typeof views;
const feedbackTypes = {
  /** 全部门店反馈记录。 */
  all: "全部",
  /** 已由顾客确认的草稿，不推断第三方发布结果。 */
  public: "已确认草稿",
  /** 仅提交给门店的反馈。 */
  internal: "顾客原文",
} as const;
type FeedbackType = keyof typeof feedbackTypes;

/** 从总览和类型筛选进入反馈列表时带上当前门店。 */
function feedbackUrl(shop?: string, type: FeedbackType = "all") {
  const params = new URLSearchParams();
  if (shop) params.set("shop", shop);
  else params.set("scope", "all");
  if (type !== "all") params.set("type", type);
  return MERCHANT_ROUTES.REVIEWS + (params.size ? "?" + params.toString() : "");
}

/** 已移除点位只展示留存的名称和访问量，保留来源门店。 */
function TouchpointTable({ shops, visits, total, members, selectedShop }: {
  shops: ShopConfig[]; visits: StoreVisit[]; total: number; members: MemberRecord[]; selectedShop?: string;
}) {
  const rows = pointActivity(shops, visits, members);

  return <section className={styles.panel}>
    <div className={styles.panelHead}><h2 id="touchpoint-heading">点位统计</h2>
      {!!rows.length && selectedShop && <ManageEntriesLink shopId={selectedShop} label="管理点位" />}
    </div>
    {rows.length ? <>
      <p className={styles.countNote}>碰卡、扫码或打开链接均按次统计。访问次数和开卡数均不代表实际进店人数。</p>
      <table className={styles.points} aria-labelledby="touchpoint-heading">
        <thead><tr><th scope="col">点位名称</th><th scope="col">点位类型</th><th scope="col">所属门店</th><th scope="col">累计新增会员卡</th><th scope="col">点位访问次数</th></tr></thead>
        <tbody>{rows.map(/** 有开卡记录时可从当前点位查看明细。 */ row => <tr key={row.id}>
          <th scope="row">{row.label}{row.removed && <span className={styles.archived}>已移除的点位</span>}</th>
          <td data-label="点位类型">{row.type}</td><td data-label="所属门店">{row.shop}</td>
          <td data-label="累计新增会员卡">{row.members > 0
            ? <Link className={styles.pointCount} href={memberUrl(row.shopId, { memberScope: "point", point: row.id })}
                aria-label={row.label + "累计新增 " + row.members + " 张卡，查看明细"}>{row.members}</Link>
            : 0}</td><td data-label="点位访问次数">{row.count}</td>
        </tr>)}</tbody>
        <tfoot><tr><th scope="row" colSpan={3}>全部点位</th><td data-label="累计新增会员卡">{members.length}</td><td data-label="点位访问次数">{total}</td></tr></tfoot>
      </table>
    </> : <EmptyState title="暂无点位"><ManageEntriesLink shopId={selectedShop} label="管理点位" /></EmptyState>}
  </section>;
}

/** 共用当前门店范围，并为三类经营任务展示对应内容。 */
export async function StoreDashboard({ view, query: filters }: { view: View; query: DashboardQuery }) {
  const requestHeaders = await headers();
  const { owner } = requireWorkspace(requestHeaders, views[view].path, filters);
  const shops = listOwnedShops(owner);
  const scope = resolveShopScope(filters, shops.map(s => s.merchant), requestHeaders);
  if (scope.type === "invalid" || ((filters.funnel || filters.b1Fact) && !filters.shop)) notFound();
  const query = { ...filters, shop: scope.type === "single" ? scope.shopId : undefined };
  const selected = query.shop ? shops.filter(/** 限定到本次选定的门店。 */ shop => shop.merchant.id === query.shop) : shops;

  if (query.funnel) {
    if (query.funnel !== "a1" || view !== "touchpoints" || !query.shop || selected.length !== 1) notFound();
    return <B1FunnelDetail shop={selected[0]} query={query} />;
  }
  if (query.b1Fact) {
    if (!query.shop || selected.length !== 1) notFound();
    return <B1EvidenceDetail shop={selected[0]} view={view} query={query} />;
  }
  const { title, path } = views[view];
  if (!shops.length) return <div className="b-workspace-page">
    <MerchantPageHeader title={title} />
    <NoStores />
  </div>;
  const feedbackType = view === "reviews" && (query.type === "public" || query.type === "internal") ? query.type : "all";
  const header = <MerchantPageHeader title={title}>
    <ShopScopeSelect action={path} shops={shops.map(/** 选择器只需要店名及编号。 */
      ({ merchant }) => ({ id: merchant.id, name: merchant.name }))} selected={query.shop}
      feedbackType={feedbackType === "all" ? undefined : feedbackType} />
    {view === "overview" && <Link className={"b-button-secondary " + styles.diagnose}
      href={"/agents/operation-diagnosis?" + new URLSearchParams(query.shop ? { shop: query.shop } : { scope: "all" })}>
      打开经营诊断<ArrowRight size={15} aria-hidden="true" />
    </Link>}
  </MerchantPageHeader>;

  const { visits, feedbacks } = readActivity(selected);
  const platforms = view === "touchpoints" ? readReviewClicks(selected) : [];
  const memberRecords = view !== "reviews" ? readMemberRecords(selected) : [];
  const total = visits.reduce((count, visit) => count + visit.count, 0);
  if (view === "touchpoints") return <div className="b-workspace-page">{header}
    <TouchpointTable shops={selected} visits={visits} total={total} members={memberRecords} selectedShop={query.shop} />
    {platforms.length > 0 && <section className={styles.panel}>
      <div className={styles.panelHead}><h2>评价平台入口点击</h2></div>
      <dl className={styles.dimensions}>{platforms.map(row =>
        <div key={row.platform}><dt>{row.name}</dt><dd>{row.clicks} 次</dd></div>)}</dl>
      <p className={styles.countNote}>仅统计顾客点击次数，无法确认是否发布评价。</p>
    </section>}
  </div>;

  const confirmed = feedbacks.filter(feedback => feedbackKind(feedback) === "assisted").length;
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
    feedbackType === "all" || feedbackKind(row) === (feedbackType === "internal" ? "original" : "assisted"));
  const replyStates = feedbackReplyStates(owner, rows
    .map(/** 只取当前列表中的反馈，避免总览加载整店任务。 */ row => row.feedbackId));
  return <div className="b-workspace-page">{header}
    {view === "overview" && <section className={styles.metrics} aria-label="经营指标">
      <MetricCard label="点位访问次数" value={total} icon={Nfc} tone="blue" />
      <MetricCard label={feedbackTypes.public} value={confirmed} icon={ClipboardCheck} tone="green" />
      <MetricCard label={feedbackTypes.internal} value={counts.internal} icon={MessageSquareWarning} tone="amber" />
      <MetricCard label="评价维度" value={dimensions.size} icon={Tags} tone="violet" />
    </section>}
    {view === "overview" && <MemberPanel shops={selected} selectedShop={query.shop}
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
        feedbacks={rows.map(/** 反馈页和总览只接收处理状态，不携带回复草稿和会话。 */ row => ({
          ...row, displayTime: formatDateTime(row.submitted), replyStatus: replyStates.get(row.feedbackId),
        }))} />
        : feedbackType !== "all" ? <EmptyState title={"暂无" + feedbackTypes[feedbackType]}>
          <Link href={feedbackUrl(query.shop)}>查看全部类型<ArrowRight size={14} aria-hidden="true" /></Link>
        </EmptyState> : <EmptyState title="暂无反馈">
          <ManageEntriesLink shopId={query.shop} label="管理评价入口" />
        </EmptyState>}
    </section>
    {view === "overview" && dimensions.size > 0 && <section className={styles.panel}>
      <div className={styles.panelHead}><h2>评价维度分布</h2></div>
      <dl className={styles.dimensions}>{[...dimensions].sort((a, b) => b[1] - a[1]).map(([name, count]) =>
        <div key={name}><dt>{name}</dt><dd>{count} 次</dd></div>)}</dl>
    </section>}
  </div>;
}
