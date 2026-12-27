/** 商户门店分享解析。先按平台限定跳转范围，再从门店标识重建干净入口，原文与追踪信息不出解析器。 */
import { randomUUID } from "node:crypto";
import { REVIEW_PLATFORM_PRESETS } from "@/config/review-platforms";
import { REVIEW_PLATFORM, ReviewTargetSchema, type ReviewTarget } from "@/domain/a1/schema";
import { reviewPlatformLinks, reviewPlatformWebUrl } from "@/lib/review-platforms";
import { ShopError } from "./http";
import { inspectReviewLink, REVIEW_HOST } from "./review-link";
import { isDianpingLogin, parseDianping } from "./review-platforms/dianping";
import { parseDouyin } from "./review-platforms/douyin";
import { parseMeituan } from "./review-platforms/meituan";
import type { SharedStore } from "./review-platforms/shared";
import { parseXiaohongshu } from "./review-platforms/xiaohongshu";

/** 只有这些短链可以展开。每条都要落在对应平台的详情页，不能跳转到其他平台。 */
const shortPlatforms = new Map<string, string>([
  [REVIEW_HOST.MEITUAN_SHORT, REVIEW_PLATFORM.MEITUAN],
  [REVIEW_HOST.DOUYIN_SHORT, REVIEW_PLATFORM.DOUYIN],
  [REVIEW_HOST.XHS_SHORT, REVIEW_PLATFORM.XIAOHONGSHU],
  [REVIEW_HOST.XHS_SHORT_CN, REVIEW_PLATFORM.XIAOHONGSHU],
]);

/** 旧版分享中的明文短链只接受初始输入并升级 HTTPS，原生地点地址只解析、不访问。 */
function shareUrl(raw: string, fromText = false): URL {
  if (!URL.canParse(raw) || raw.includes("\\")) throw new ShopError(422, "分享链接格式不正确，请重新复制。");
  const url = new URL(raw);
  if (url.username || url.password || url.port) throw new ShopError(422, "门店链接不能包含登录凭据或自定义端口。");
  if (url.protocol === "xhsdiscover:" && raw === url.href) return url;
  if (fromText && url.protocol === "http:" && shortPlatforms.has(url.hostname) && url.hostname !== REVIEW_HOST.DOUYIN_SHORT) {
    url.protocol = "https:";
  }
  if (url.protocol !== "https:") throw new ShopError(422, "请使用平台提供的安全门店链接。");
  return url;
}

/** 通过精确域名选择平台解析器，所有未识别的普通链接均在联网前拒绝。 */
function identifyStore(url: URL, text: string): SharedStore {
  if (url.protocol === "xhsdiscover:") return parseXiaohongshu(url, text);
  switch (url.hostname) {
    case REVIEW_HOST.DIANPING:
    case "www.dianping.com":
      return parseDianping(url, text);
    case REVIEW_HOST.MEITUAN:
      return parseMeituan(url, text);
    case REVIEW_HOST.DOUYIN:
      return parseDouyin(url, text);
    case REVIEW_HOST.XHS:
      return parseXiaohongshu(url, text);
    case "www.douyin.com":
    case "www.iesdouyin.com":
      throw new ShopError(422, "请分享抖音地点详情页，视频、账号和商品链接无法识别分店。");
    default:
      throw new ShopError(422, "请分享大众点评、美团餐饮、抖音或小红书的门店详情页。");
  }
}

/** 只请求去掉查询参数的短码，每个短链域名最多一次。小红书允许其两个短域之间转接。 */
async function resolveStore(source: URL, text: string, signal: AbortSignal): Promise<SharedStore> {
  const expected = shortPlatforms.get(source.hostname);
  let url = source;
  const visited = new Set<string>();
  while (url.protocol === "https:" && shortPlatforms.has(url.hostname)) {
    if (shortPlatforms.get(url.hostname) !== expected || visited.has(url.hostname) || visited.size >= 2) {
      throw new ShopError(422, "短链重定向异常，请从门店详情页重新分享。");
    }
    visited.add(url.hostname);
    const pattern = expected === REVIEW_PLATFORM.XIAOHONGSHU
      ? /^\/(?:[A-Za-z0-9]\/)?[A-Za-z0-9_-]{1,100}\/?$/u
      : /^\/[A-Za-z0-9_-]{1,100}\/?$/u;
    if (!pattern.test(url.pathname)) throw new ShopError(422, "短链格式不正确，请重新复制。");
    const location = await inspectReviewLink(new URL(url.pathname, url.origin), signal);
    if (!location) throw new ShopError(422, "短链已失效或无法展开，请重新分享门店。");
    url = shareUrl(location);
  }
  const store = identifyStore(url, text);
  if (expected && store.platform !== expected) throw new ShopError(422, "短链未指向同一平台的门店。");
  return store;
}

/** 分享资料仅用于核对，舍弃过长、混入链接或可能包含联系方式的字段。 */
function previewField(text: string | undefined, length: number): string | undefined {
  const clean = text?.trim();
  if (!clean || clean.length > length || /电话|手机|联系方式|https?:|@|(?:\d[\s-]*){7}/iu.test(clean)) return;
  return clean;
}

/** 解析并核对一条分享。登录提示只能生成待核对候选，服务端不会自动签发核验时间。 */
export async function resolveReviewTarget(text: string, requestSignal: AbortSignal): Promise<ReviewTarget> {
  const links = text.match(/(?:https?|xhsdiscover):\/\/[^\s<>"'，。；、【】（）]+/giu);
  if (links?.length !== 1) throw new ShopError(422, "请一次粘贴一条门店分享链接。");
  const raw = links[0].startsWith("xhsdiscover:") ? links[0] : links[0].replace(/[.,;!！]+$/u, "");
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(6000)]);
  const source = shareUrl(raw, true);
  const prefix = text.slice(0, text.indexOf(raw)).trim().replace(/\s+/gu, " ");
  const store = await resolveStore(source, prefix, signal);
  const { platform, poiId, poiIdEncrypt, variant } = store;
  const webUrl = reviewPlatformWebUrl(platform, poiId, poiIdEncrypt, variant);
  const preset = REVIEW_PLATFORM_PRESETS.find(/** 复用工作台已有平台名称。 */ (item): boolean => item.id === platform);
  if (!webUrl || !preset) throw new ShopError(422, "未识别到有效门店编号，请从门店详情页重新分享。");
  const page = new URL(webUrl);
  const location = await inspectReviewLink(page, signal);
  if (location && (platform !== REVIEW_PLATFORM.DIANPING || !isDianpingLogin(page, location, poiId))) {
    throw new ShopError(422, "页面跳转后无法确认是同一分店，请核对门店链接。");
  }
  return ReviewTargetSchema.parse({
    id: randomUUID(), platform, displayName: preset.name, poiId, webUrl,
    ...reviewPlatformLinks(platform, poiId, poiIdEncrypt),
    storeName: previewField(store.storeName, 120),
    storeAddress: previewField(store.storeAddress, 240),
    ...(location ? { needsConfirmation: true } : {}),
  });
}
