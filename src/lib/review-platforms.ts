/** 商户解析、整店保存和顾客端共用的门店直链。只携带平台门店标识。 */
import type { ReviewTarget } from "@/domain/a1/schema";

type Links = Pick<ReviewTarget, "appUrl" | "reviewAppUrl" | "targetType">;

/** 只为已适配的门店类型生成地址，未知类型交给调用方提示重新分享。 */
export function reviewPlatformLinks(platform: string, poiId: string, poiIdEncrypt?: string): Links {
  if (platform === "dianping" && /^[A-Za-z0-9_-]{1,80}$/u.test(poiId)) {
    if (/^\d+$/u.test(poiId)) return { appUrl: "dianping://shopinfo?id=" + poiId, targetType: "store" };
    return {
      appUrl: "dianping://shopinfo?shopuuid=" + poiId,
      reviewAppUrl: "dianping://addreview?shopuuid=" + poiId,
      targetType: "review",
    };
  }
  if (platform === "xiaohongshu" && /^[A-Za-z0-9_-]{1,80}$/u.test(poiId)) {
    return { appUrl: "xhsdiscover://poi/" + poiId, targetType: "store" };
  }
  if (!/^[1-9]\d{0,24}$/u.test(poiId)) return {};
  if (platform === "douyin") return { appUrl: "snssdk1128://poi/detail?id=" + poiId, targetType: "store" };
  if (platform === "meituan" && poiIdEncrypt && /^[A-Za-z0-9_-]{1,256}$/u.test(poiIdEncrypt)) {
    const query = new URLSearchParams({
      mrn_biz: "meishi", mrn_entry: "food-poi", mrn_component: "food-poi", poiId, poiIdEncrypt,
    });
    // 仅适用于美团餐饮分享。写评价页使用小写 referid/refertype，不携带账号、订单或来源追踪。
    const review = new URLSearchParams({
      mrn_biz: "group", mrn_entry: "review-edit-page", mrn_component: "review-edit-page",
      shopId: poiId, refertype: "164", referid: poiId, bu_type: "food",
    });
    return { appUrl: "imeituan://www.meituan.com/mrn?" + query,
      reviewAppUrl: "imeituan://www.meituan.com/mrn?" + review, targetType: "review" };
  }
  return {};
}

/** 不保存原分享者的追踪参数或原始分享文案，网页版与 App 必须指向同一门店。 */
export function reviewPlatformWebUrl(
  platform: string, poiId: string, poiIdEncrypt?: string, variant?: "shopshare" | "shop",
): string {
  const { appUrl } = reviewPlatformLinks(platform, poiId, poiIdEncrypt);
  if (!appUrl) return "";
  if (platform === "dianping") return "https://m.dianping.com/" + (variant ?? "shopinfo") + "/" + poiId;
  if (platform === "xiaohongshu") return "https://www.xiaohongshu.com/apps/sns-poi/detail/" + poiId;
  if (platform === "douyin") return "https://aweme.snssdk.com/falcon/poi_mwa/poi_detail?poi_id=" + poiId;
  return "https://w.dianping.com/cube/evoke/meituan.html?url=" + encodeURIComponent(appUrl);
}

/** 保留历史自定义 App 地址，拒绝脚本、文件、系统动作及调用方自带的 Android Intent。 */
function safeAppUrl(value: string): boolean {
  const match = /^([a-z][a-z0-9+.-]*):(?:\/\/)?[^\s\\/][^\s\\]*$/iu.exec(value);
  return !!match && !/^(?:javascript|vbscript|file|filesystem|data|blob|http|https|intent|content|about|chrome|market|tel|sms|mailto)$/iu.test(match[1]) &&
    !/\p{Cc}/u.test(value) && !/#Intent;/iu.test(value);
}

/** 解析结果须整体匹配同一组模板，不能通过手工 PUT 替换其中的目标地址。 */
export function validReviewLinks(target: ReviewTarget): boolean {
  const { platform, poiId, appUrl, reviewAppUrl, targetType, webUrl } = target;
  if (!poiId) {
    if (targetType || reviewAppUrl || target.verifiedAt || target.storeAddress || target.storeName || target.needsConfirmation) return false;
    if (!appUrl || appUrl === "dianping://" || appUrl === "imeituan://") return true;
    if (!safeAppUrl(appUrl)) return false;
    if (platform === "dianping") return appUrl.startsWith("dianping://");
    if (platform === "meituan") return appUrl.startsWith("imeituan://");
    if (platform === "douyin") return appUrl.startsWith("snssdk1128://");
    return true;
  }
  if (!appUrl || !URL.canParse(appUrl)) return false;
  const encrypted = new URL(appUrl).searchParams.get("poiIdEncrypt") ?? undefined;
  const expected = reviewPlatformLinks(platform, poiId, encrypted);
  // 点评不同业态的网页路由不可互换。仅允许相同 UUID 对应的三种规范地址。
  const variant = webUrl.startsWith("https://m.dianping.com/shopshare/") ? "shopshare"
    : webUrl.startsWith("https://m.dianping.com/shop/") ? "shop" : undefined;
  return appUrl === expected.appUrl && reviewAppUrl === expected.reviewAppUrl && targetType === expected.targetType &&
    webUrl === reviewPlatformWebUrl(platform, poiId, encrypted, variant);
}
