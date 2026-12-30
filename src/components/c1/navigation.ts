/** C1 共用编辑器，通过入口和内容范围选择数据及返回位置。 */
import type { ContentScope } from "@/domain/a2/content-scope";
export type Surface = "workspace" | "tap";
export type StudioLocation = ({ surface: "workspace"; card?: string } | { surface: "tap"; card: string }) & {
  contentScope?: ContentScope; basePath?: string; returnShop?: string; returnCard?: string; returnJob?: string;
};
export type Source = { from?: string; origin?: string; job?: string; card?: string; scope?: string; view?: string; contentScope?: string; shop?: string; returnCard?: string; returnJob?: string };
export type StudioSearch = { [K in keyof Source]?: string | string[] };
export const workspace = "/agents/content-workspace";

/** 重复的查询参数不能决定来源，点位路径中的卡号由路由单独传递。 */
export function readSource(query: StudioSearch): Source {
  const source: Source = {};
  for (const key of ["from", "origin", "job", "card", "scope", "view", "contentScope"] as const) {
    const value = query[key];
    if (typeof value === "string" && value) source[key] = key === "card" ? value.toUpperCase() : value;
  }
  if (typeof query.shop === "string" && /^[a-zA-Z0-9_-]{1,90}$/.test(query.shop)) source.shop = query.shop;
  if (typeof query.returnCard === "string" && /^[a-zA-Z0-9_-]{1,90}$/.test(query.returnCard)) source.returnCard = query.returnCard.toUpperCase();
  if (typeof query.returnJob === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(query.returnJob)) source.returnJob = query.returnJob;
  return source;
}

/** 旧 A2 工作台深链尚未携带范围参数；显式合法范围优先，否则沿用已知顾客来源。 */
export function workspaceContentScope(source: Source): ContentScope {
  if (source.contentScope === "merchant" || source.contentScope === "customer") return source.contentScope;
  const customerSources = ["a2", "workspace-a2"];
  return customerSources.includes(source.from ?? "") || customerSources.includes(source.origin ?? "")
    ? "customer" : "merchant";
}

/** 仅工作台出片链路保留经营总览的筛选，返回出片时由服务端重新核验门店。 */
export function workspaceLocation(source: Source) {
  const contentScope = workspaceContentScope(source);
  // 项目库可切换「全部点位」，原出片点位只用于返回，不参与读取作品的范围判定。
  const fromVideo = isA2Origin("workspace", source) && contentScope === "customer";
  const returnCard = fromVideo ? source.returnCard || source.card : undefined;
  const returnShop = returnCard ? source.shop : undefined;
  const returnJob = returnCard ? source.returnJob : undefined;
  return { surface: "workspace" as const, card: source.card, contentScope, returnShop, returnCard, returnJob };
}

/** 顾客借用工作台布局时仍保留匿名内容范围。 */
export function locationScope(location: StudioLocation): ContentScope {
  return location.surface === "tap" ? "customer" : location.contentScope ?? "merchant";
}

function scopeQuery(location: StudioLocation, fromA2: boolean) {
  const query = new URLSearchParams();
  if (location.surface === "workspace" && (fromA2 || locationScope(location) === "customer")) {
    query.set("contentScope", locationScope(location));
    if (fromA2 && location.returnShop) query.set("shop", location.returnShop);
    if (fromA2 && location.returnCard && location.returnCard !== location.card) query.set("returnCard", location.returnCard);
  }
  if (fromA2 && location.returnJob) query.set("returnJob", location.returnJob);
  return query;
}

function base(location: StudioLocation) {
  return location.surface === "tap" ? (location.basePath ?? "/t/" + encodeURIComponent(location.card)) + "/studio" : workspace;
}

function href(path: string, query: URLSearchParams) {
  return query.size ? path + "?" + query : path;
}

function a2Source(surface: Surface) {
  return surface === "workspace" ? "workspace-a2" : "a2";
}

/** 旧工程退回全店项目库时，避免无参数地址跳转到新创作台。 */
export function libraryHref(location: StudioLocation, fromA2 = false): string {
  const query = scopeQuery(location, fromA2);
  if (fromA2) query.set("from", a2Source(location.surface));
  if (location.surface === "workspace" && location.card) query.set("card", location.card);
  if (!location.card && locationScope(location) === "merchant") query.set("view", "library");
  return href(base(location), query);
}

/** 从出片入口直接打开创作台，只有明确选择经营范围才走商户入口。 */
export function a2LibraryHref(surface: Surface, card: string, basePath?: string, returnShop?: string,
  returnJob?: string, contentScope: ContentScope = "customer"): string {
  return libraryHref({surface, card, contentScope, basePath, returnShop, returnJob}, true);
}

/** 经营用户按任务引用原片，顾客继续按原作品编号进入个人剪辑。 */
export function a2ProjectHref(surface: Surface, card: string, workId: string, jobId: string, basePath?: string,
  returnShop?: string, contentScope: ContentScope = "customer"): string {
  const query = new URLSearchParams({from: a2Source(surface)});
  if (surface === "workspace") query.set("contentScope", contentScope);
  if (surface === "workspace") query.set("card", card);
  if (surface === "workspace" && returnShop) query.set("shop", returnShop);
  query.set("job", jobId);
  if (surface === "workspace" && contentScope === "merchant") return href(workspace, query);
  return href(base({surface, card, basePath}) + "/projects/" + encodeURIComponent(workId), query);
}

/** 经营目录和成片返回都显式携带经营范围，历史无标记链接仍按匿名会话恢复。 */
export function videoHref(surface: Surface, card: string, job?: string, basePath?: string,
  returnShop?: string, contentScope: ContentScope = "customer"): string {
  const query = new URLSearchParams();
  if (surface === "workspace" && returnShop) query.set("shop", returnShop);
  if (surface === "workspace") query.set("card", card);
  if (job) query.set("job", job);
  if (surface === "workspace" && contentScope === "merchant") query.set("contentScope", contentScope);
  return href(surface === "workspace" ? "/agents/tap-video" : (basePath ?? "/t/" + encodeURIComponent(card)) + "/video", query);
}

export function newProjectHref(location: StudioLocation, card: string, view: "blank" | "library", fromA2: boolean) {
  const query = scopeQuery(location, fromA2);
  if (location.surface === "workspace") {
    query.set("card", card);
    if (location.card) query.set("scope", "card");
  }
  if (view === "library") query.set("view", view);
  if (fromA2) query.set("origin", a2Source(location.surface));
  return href(base(location) + "/new", query);
}

export function listProjectHref(location: StudioLocation, id: string, fromA2: boolean) {
  const query = scopeQuery(location, fromA2);
  query.set("from", "list");
  if (location.surface === "workspace" && location.card) query.set("card", location.card);
  if (fromA2) query.set("origin", a2Source(location.surface));
  return href(base(location) + "/projects/" + encodeURIComponent(id), query);
}

export function projectExit(location: StudioLocation, context: { cardId: string; sourceJobId: string | null }, source: Source) {
  const from = a2Source(location.surface);
  const libraryLabel = location.surface === "tap" ? "返回我的剪辑" : "返回项目库";
  if (location.card === context.cardId) {
    if (source.from === from && context.sourceJobId && source.job === context.sourceJobId) {
      return {label: "返回这条成片", href: videoHref(location.surface, context.cardId, context.sourceJobId, location.basePath, location.returnShop, location.contentScope)};
    }
    if (source.from === "list") return {label: libraryLabel, href: libraryHref(location, source.origin === from)};
  }
  if (location.surface === "workspace" && location.returnCard && isA2Origin("workspace", source)) {
    return {label: libraryLabel, href: libraryHref({...location, card:undefined}, true)};
  }
  return {label: libraryLabel, href: libraryHref(location.surface === "tap" ? location : {surface:"workspace", contentScope:location.contentScope})};
}

export function isA2Origin(surface: Surface, source: Source) {
  const value = a2Source(surface);
  return source.origin === value || source.from === value;
}

/** 旧系统把两种 A2 的链接都生成为轻量页面，带旧标记的书签继续使用顾客界面。 */
export function legacyTapHref(source: Source, suffix = "") {
  if ((source.from !== "a2" && source.origin !== "a2") || !source.card || !/^[A-Z0-9_-]+$/.test(source.card)) return null;
  const query = new URLSearchParams();
  for (const key of ["from", "origin", "job", "view", "scope"] as const) {
    if (source[key]) query.set(key, source[key]);
  }
  return href(base({surface:"tap", card:source.card}) + suffix, query);
}
