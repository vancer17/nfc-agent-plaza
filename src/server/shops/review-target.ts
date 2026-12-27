/** 把平台门店分享文本解析为候选入口。仅采用可识别的门店标识，分店资料只用于商户核对。 */
import { randomUUID } from "node:crypto";
import { REVIEW_PLATFORM_PRESETS } from "@/config/review-platforms";
import { REVIEW_PLATFORM, ReviewTargetSchema, type ReviewTarget } from "@/domain/a1/schema";
import { reviewPlatformLinks, reviewPlatformWebUrl } from "@/lib/review-platforms";
import { ShopError } from "./http";
import { inspectReviewLink, REVIEW_HOST } from "./review-link";

/** 保留原始字符串精度的门店标识，不携带分享者账号或营销参数。 */
interface Store {
  platform: string;
  poiId: string;
  poiIdEncrypt?: string;
}

/** 无法确认是受支持的门店时，拒绝推测门店或使用任意外部链接。 */
function invalidLink(): never {
  throw new ShopError(422, "未识别到有效门店，请从大众点评、美团餐饮或抖音的门店详情页重新分享。");
}

/** 拒绝凭据、非默认端口及非 HTTPS 跳转，旧版美团短链只取路径并升级协议。 */
function shareUrl(raw: string, fromText = false): URL {
  if (!URL.canParse(raw) || raw.includes("\\")) invalidLink();
  const url = new URL(raw);
  if (url.username || url.password || url.port) invalidLink();
  if (fromText && url.hostname === REVIEW_HOST.MEITUAN_SHORT && url.protocol === "http:") url.protocol = "https:";
  if (url.protocol !== "https:") invalidLink();
  return url;
}

/** 不允许门店标识等关键参数出现歧义，重复或缺失均拒绝。 */
function value(url: URL, name: string): string {
  const values = url.searchParams.getAll(name);
  if (values.length !== 1 || !values[0]) invalidLink();
  return values[0];
}

/** 只认门店详情路径。美团中转页内嵌的原生链接只取餐饮门店参数，不直接返回或访问。 */
function identifyStore(url: URL): Store {
  const { hostname, pathname } = url;
  if (hostname === REVIEW_HOST.DIANPING || hostname === "www.dianping.com") {
    const id = /^\/(?:shopinfo|shop)\/([^/]+)\/?$/u.exec(pathname)?.[1];
    if (!id || id === "login-redirect" || id === "error") invalidLink();
    return { platform: REVIEW_PLATFORM.DIANPING, poiId: id };
  }
  if (hostname === REVIEW_HOST.DOUYIN && pathname === "/falcon/poi_mwa/poi_detail") {
    return { platform: REVIEW_PLATFORM.DOUYIN, poiId: value(url, "poi_id") };
  }
  if (hostname === REVIEW_HOST.MEITUAN && pathname === "/cube/evoke/meituan.html") {
    const raw = value(url, "url");
    if (!raw.startsWith("imeituan://www.meituan.com/mrn?") || !URL.canParse(raw)) invalidLink();
    const app = new URL(raw);
    if (value(app, "mrn_biz") !== "meishi" || value(app, "mrn_entry") !== "food-poi" ||
        value(app, "mrn_component") !== "food-poi") invalidLink();
    return { platform: REVIEW_PLATFORM.MEITUAN, poiId: value(app, "poiId"), poiIdEncrypt: value(app, "poiIdEncrypt") };
  }
  return invalidLink();
}

/** 短链仅允许一次跳到对应平台门店。去除所有查询字段之后才发起短链请求。 */
async function resolveStore(url: URL, signal: AbortSignal): Promise<Store> {
  if (url.hostname !== REVIEW_HOST.MEITUAN_SHORT && url.hostname !== REVIEW_HOST.DOUYIN_SHORT) return identifyStore(url);
  if (!/^\/[A-Za-z0-9_-]{1,100}\/?$/u.test(url.pathname)) invalidLink();
  const location = await inspectReviewLink(new URL(url.pathname, url.origin), signal);
  if (!location) invalidLink();
  const store = identifyStore(shareUrl(location));
  const expected = url.hostname === REVIEW_HOST.MEITUAN_SHORT ? REVIEW_PLATFORM.MEITUAN : REVIEW_PLATFORM.DOUYIN;
  if (store.platform !== expected) invalidLink();
  return store;
}

/** 点评对未登录访客返回同门店的登录提示，错误页和其他重定向都不作为有效门店。 */
function isStoreLogin(location: string, store: URL): boolean {
  if (store.hostname !== REVIEW_HOST.DIANPING || !URL.canParse(location, store)) return false;
  const login = new URL(location, store);
  if (login.origin !== store.origin || login.username || login.password || login.pathname !== "/shopinfo/login-redirect") return false;
  const target = value(login, "redir");
  return target === store.href || target === store.href.replace("https:", "http:");
}

/** 分享资料为非必需提示，舍弃过长或混入联系方式的字段。 */
function previewField(text: string | undefined, length: number): string | undefined {
  const clean = text?.trim().replace(/\s+/gu, " ");
  if (!clean || clean.length > length || /电话|手机|联系方式|https?:|(?:\d[\s-]*){7}/iu.test(clean)) return;
  return clean;
}

/** 仅提取平台分享格式中的名称和地址，裸链不推测门店资料。 */
function storePreview(prefix: string, platform: string): Pick<ReviewTarget, "storeName" | "storeAddress"> {
  const text = prefix.trim();
  if (platform === REVIEW_PLATFORM.DOUYIN) {
    const name = /^(?:\d+\s*[-－]\s*)?([^，,\n]+)[，,]\s*(?:人均|戳链接查看地点详情)/u.exec(text)?.[1];
    return { storeName: previewField(name, 120) };
  }
  const name = /^【([^】]+)】/u.exec(text)?.[1];
  const address = platform === REVIEW_PLATFORM.MEITUAN
    ? /【地址[：:]([^】]+)】/u.exec(text)?.[1]
    : /[¥￥]\s*\d+(?:\.\d+)?\/人\s+\S+\s+\S+\s+([^【】]+)$/u.exec(text)?.[1];
  return { storeName: previewField(name, 120), storeAddress: previewField(address, 240) };
}

/** 解析并核对一条分享，返回干净的待确认配置，不保存原文或签发核验时间。 */
export async function resolveReviewTarget(text: string, requestSignal: AbortSignal): Promise<ReviewTarget> {
  const links = text.match(/https?:\/\/[^\s<>"'，。；、【】（）]+/giu);
  if (links?.length !== 1) throw new ShopError(422, "请一次粘贴一条门店分享链接。");
  const raw = links[0].replace(/[.,;!！]+$/u, "");
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(6000)]);
  const { platform, poiId, poiIdEncrypt } = await resolveStore(shareUrl(raw, true), signal);
  const webUrl = reviewPlatformWebUrl(platform, poiId, poiIdEncrypt);
  if (!webUrl) invalidLink();
  const page = new URL(webUrl);
  const location = await inspectReviewLink(page, signal);
  if (location && !isStoreLogin(location, page)) invalidLink();
  const preset = REVIEW_PLATFORM_PRESETS.find(/** 复用工作台已有平台名称。 */ (item): boolean => item.id === platform);
  if (!preset) invalidLink();
  return ReviewTargetSchema.parse({
    id: randomUUID(), platform, displayName: preset.name, poiId, webUrl,
    ...reviewPlatformLinks(platform, poiId, poiIdEncrypt),
    ...storePreview(text.slice(0, text.indexOf(raw)), platform),
  });
}
