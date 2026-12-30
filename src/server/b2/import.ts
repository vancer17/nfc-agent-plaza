/** 复用经营诊断的表头、分店过滤和去重。原评编号仅由本次商户导入单独处理。 */
import "server-only";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ReviewRecord } from "@/domain/b1/reviews";
import type { B2ImportRow } from "@/domain/b2/schema";
import { b2ImportRowSchema } from "@/domain/b2/schema";
import type { ShopConfig } from "@/domain/shops";
import { REVIEW_PLATFORM_PRESETS } from "@/config/review-platforms";
import { originalReviewLink, singleReviewUrl, type OriginalLink } from "@/lib/platform-review-link";
import { normalizeReviewRows, type ReviewRowSource } from "@/server/b1/review-import";
import { readWorkbook } from "@/server/b1/workbook";
import { ShopError } from "@/server/shops/http";
import { inspectReviewLink, REVIEW_HOST } from "@/server/shops/review-link";
import { withB2Db } from "./repository";
import { suspectedReviews } from "./review-source";
import { previewTime, reviewDay, reviewTime, reviewTimeColumn } from "./review-time";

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

/** 仅展示导入前核对需要的字段，疑似重复时附上原评编号。 */
function previewLine(row: B2ImportRow, suspected = false): string {
  const name = REVIEW_PLATFORM_PRESETS.find(/** 取已识别平台的中文名称。 */ (item): boolean => item.id === row.platform)!.name;
  const label = suspected ? name + " #" + row.platformReviewId : name;
  return [label, previewTime(row.submitted), row.score ? row.score + " 星" : "无评分", row.text.slice(0, 72)].join(" · ");
}

/** 预览与确认使用同一份已筛选清单，回传摘要中不包含完整原文。 */
interface ReviewWorkbook {
  reviews: B2ImportRow[];
  summary: { count: number; skipped: number; suspected: number; suspectedPreview: string[]; preview: string[]; digest: string };
}

/** 导入批次只包含可核对的已发表文字，预览与确认重算相同内容，不在服务端暂存原表。 */
export async function reviewWorkbook(owner: string, shop: ShopConfig, file: FormDataEntryValue | null): Promise<ReviewWorkbook> {
  const rows = await readWorkbook(file, true);
  const times = await reviewTimeColumn(rows, file);
  const details = new Map<string, ReviewRowSource>();
  const submitted = new Map<string, string>();
  const mixed = new Set<string>();
  const { merchant } = shop;
  /** 在共用导入器合并同一编号前先保留精确时间与分店信息。 */
  function collect(record: ReviewRecord, source: ReviewRowSource): void {
    if (record.channel === "店内反馈") throw new ShopError(422, "第 " + source.line + " 行是店内反馈，请移除后再导入。");
    if (source.rawScore && !Number.isInteger(record.stars)) {
      throw new ShopError(422, "第 " + source.line + " 行评分须为 1–5 的整数或留空。");
    }
    const time = reviewTime(times[source.line - 2], source.line);
    const priorTime = submitted.get(record.ref);
    if (time && priorTime && time.length > 10 && priorTime.length > 10 && time !== priorTime) {
      throw new ShopError(422, "同一评价编号对应了不同时间，请核对原评。");
    }
    if (time && (!priorTime || time.length > 10)) submitted.set(record.ref, time);
    if (time) record.date = reviewDay(time);
    const prior = details.get(record.ref);
    if (prior && !!source.externalStore !== !!prior.externalStore) mixed.add(record.ref);
    if (prior?.url && source.url && originalReviewLink(prior.url)?.originalUrl !== originalReviewLink(source.url)?.originalUrl) {
      throw new ShopError(422, "同一评价编号对应了不同链接，请核对原评。");
    }
    details.set(record.ref, { ...source, url: source.url || prior?.url || "", externalStore: source.externalStore || prior?.externalStore || "" });
  }
  const result = normalizeReviewRows(rows, merchant.id, merchant.name, collect);
  const candidates: B2ImportRow[] = [];
  for (const record of result.records) {
    if (!record.text) continue;
    const source = details.get(record.ref)!;
    const platform = sources.get(record.source.normalize("NFKC").toLowerCase().trim());
    if (!platform) throw new ShopError(422, "第 " + source.line + " 行缺少支持的平台，请使用大众点评、美团、抖音或小红书。");
    const bound = merchant.reviewTargets.find(/** 核对门店已绑定的平台编号。 */ (entry): boolean => entry.platform === platform)?.poiId;
    if (source.externalStore && bound && bound !== source.externalStore) {
      throw new ShopError(422, "第 " + source.line + " 行的平台门店编号与本店绑定不一致。");
    }
    if (bound) mixed.delete(record.ref);
    candidates.push(checkedReview({
      platform, text: record.text, score: record.stars, rowKey: record.ref,
      submitted: submitted.get(record.ref) ?? record.date, platformShopId: source.externalStore || bound,
      platformReviewId: source.id || undefined, originalUrl: source.url || undefined,
    }));
  }
  if (!candidates.length) throw new ShopError(422, "没有可导入的评价原文，请检查表格。");
  const suspected = withB2Db(/** 重算本批与本店已有原评的重复关系。 */ (db: DatabaseSync): Set<B2ImportRow> =>
    suspectedReviews(db, owner, merchant.id, candidates));
  const reviews: B2ImportRow[] = [];
  for (const row of candidates) {
    if (row.rowKey && mixed.has(row.rowKey)) suspected.add(row);
    if (!suspected.has(row)) reviews.push(row);
  }
  const digest = createHash("sha256").update(JSON.stringify([merchant.id, shop.version, candidates, [...suspected]])).digest("hex");
  const preview = reviews.slice(0, 3).map(/** 列出前三条可确认原评。 */ (row: B2ImportRow): string => previewLine(row));
  const suspectedPreview = [...suspected].slice(0, 3).map(/** 只显示需核对的原评。 */ (row: B2ImportRow): string => previewLine(row, true));
  return { reviews, summary: {
    count: reviews.length, skipped: rows.length - reviews.length, suspected: suspected.size, suspectedPreview, preview, digest,
  } };
}
