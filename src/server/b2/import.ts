/** 复用经营诊断的表头、分店过滤和去重。原评编号仅由本次商户导入单独处理。 */
import "server-only";
import { createHash } from "node:crypto";
import type { B2ImportRow } from "@/domain/b2/schema";
import { b2ImportRowSchema } from "@/domain/b2/schema";
import type { ShopConfig } from "@/domain/shops";
import { REVIEW_PLATFORM_PRESETS } from "@/config/review-platforms";
import { originalReviewLink, singleReviewUrl, type OriginalLink } from "@/lib/platform-review-link";
import { normalizeReviewRows, type ReviewRowSource } from "@/server/b1/review-import";
import { readWorkbook } from "@/server/b1/workbook";
import { ShopError } from "@/server/shops/http";
import { inspectReviewLink, REVIEW_HOST } from "@/server/shops/review-link";

const sources = new Map<string, B2ImportRow["platform"]>([
  ["大众点评", "dianping"], ["点评", "dianping"], ["dianping", "dianping"],
  ["美团", "meituan"], ["美团餐饮", "meituan"], ["meituan", "meituan"],
  ["抖音", "douyin"], ["抖音团购", "douyin"], ["douyin", "douyin"],
  ["小红书", "xiaohongshu"], ["xiaohongshu", "xiaohongshu"], ["xhs", "xiaohongshu"],
]);
const shortLinks = new Map<string, B2ImportRow["platform"][]>([
  [REVIEW_HOST.MEITUAN_SHORT, ["meituan", "dianping"]],
  [REVIEW_HOST.DOUYIN_SHORT, ["douyin"]],
  [REVIEW_HOST.XHS_SHORT, ["xiaohongshu"]],
  [REVIEW_HOST.XHS_SHORT_CN, ["xiaohongshu"]],
]);

/** 只向受信的短链域名发请求，不抓取评价内容；每次跳转重新限定平台。 */
export async function resolveOriginal(share: string, requestSignal: AbortSignal): Promise<OriginalLink> {
  let source = singleReviewUrl(share);
  const expect = source && shortLinks.get(source.hostname);
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(6000)]);
  const visited = new Set<string>();
  while (source && expect && shortLinks.has(source.hostname)) {
    const valid = shortLinks.get(source.hostname);
    if (visited.has(source.hostname) || visited.size >= 2 || !valid?.some(p => expect.includes(p)) ||
        !/^\/(?:[A-Za-z0-9]\/)?[\w-]{1,100}\/?$/u.test(source.pathname)) {
      throw new ShopError(422, "分享短链异常，请重新复制原评价链接。");
    }
    visited.add(source.hostname);
    const next = await inspectReviewLink(new URL(source.pathname, source.origin), signal);
    source = next?.startsWith("https://") ? singleReviewUrl(next) : undefined;
  }
  const result = source && originalReviewLink(source.href);
  if (!result || (expect && !expect.includes(result.platform))) {
    throw new ShopError(422, "无法识别单条评价。请核对链接，或清空链接后手动添加原文。");
  }
  return result;
}

/** 持久化前重新校验原文链接与平台，不能用前端预览结果绕过校验。 */
export function checkedReview(input: B2ImportRow): B2ImportRow {
  const link = input.originalUrl ? originalReviewLink(input.originalUrl) : undefined;
  if (input.originalUrl && (!link || link.platform !== input.platform ||
    (link.platformReviewId && input.platformReviewId && input.platformReviewId !== link.platformReviewId))) {
    throw new ShopError(422, "链接与平台或评价编号不匹配，请核对原评。表格请使用单条内容的完整地址。");
  }
  return b2ImportRowSchema.parse({ ...input, originalUrl: link?.originalUrl, platformReviewId: link?.platformReviewId ?? input.platformReviewId });
}

/** 导入批次只包含可核对的已发表文字，预览与确认重算相同内容，不在服务端暂存原表。 */
export async function reviewWorkbook(shop: ShopConfig, file: FormDataEntryValue | null) {
  const rows = await readWorkbook(file, true);
  const details = new Map<string, ReviewRowSource>();
  const { merchant } = shop;
  const result = normalizeReviewRows(rows, merchant.id, merchant.name, (record, source) => {
    if (record.channel === "店内反馈") throw new ShopError(422, "第 " + source.line + " 行是店内反馈，请移除后再导入。");
    if (source.rawScore && !Number.isInteger(record.stars)) {
      throw new ShopError(422, "第 " + source.line + " 行评分须为 1–5 的整数或留空。");
    }
    const prior = details.get(record.ref);
    if (prior?.url && source.url && originalReviewLink(prior.url)?.originalUrl !== originalReviewLink(source.url)?.originalUrl) {
      throw new ShopError(422, "同一评价编号对应了不同链接，请核对原评。");
    }
    details.set(record.ref, { ...source, url: source.url || prior?.url || "", externalStore: source.externalStore || prior?.externalStore || "" });
  });
  const reviews = result.records.filter(record => record.text).map(record => {
    const source = details.get(record.ref)!;
    const platform = sources.get(record.source.normalize("NFKC").toLowerCase().trim());
    if (!platform) throw new ShopError(422, "第 " + source.line + " 行缺少支持的平台，请使用大众点评、美团、抖音或小红书。");
    const bound = merchant.reviewTargets.find(entry => entry.platform === platform)?.poiId;
    if (source.externalStore && bound && bound !== source.externalStore) {
      throw new ShopError(422, "第 " + source.line + " 行的平台门店编号与本店绑定不一致。");
    }
    return checkedReview({
      platform, text: record.text, score: record.stars, rowKey: record.ref,
      submitted: record.date ? record.date + "T00:00:00+08:00" : null, platformShopId: source.externalStore || bound,
      platformReviewId: source.id || undefined, originalUrl: source.url || undefined,
    });
  });
  if (!reviews.length) throw new ShopError(422, "没有可导入的评价原文，请检查表格。");
  const digest = createHash("sha256").update(JSON.stringify([merchant.id, shop.version, reviews])).digest("hex");
  const preview = reviews.slice(0, 3).map(row => {
    const name = REVIEW_PLATFORM_PRESETS.find(item => item.id === row.platform)!.name;
    return [name, row.score ? row.score + " 星" : "无评分", row.text.slice(0, 72)].join(" · ");
  });
  return { reviews, summary: { count: reviews.length, skipped: rows.length - reviews.length, preview, digest } };
}
