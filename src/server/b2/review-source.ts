/** 真实店内反馈与商家导入的原评分开保存，工作台统一分页。 */
import "server-only";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { feedbackKind } from "@/domain/a1/feedback-kind";
import { REVIEW_PLATFORM_PRESETS } from "@/config/review-platforms";
import { originalReviewLink } from "@/lib/platform-review-link";
import {
  b2ComplaintSignal, b2ContentRisk, b2ImportRowSchema, type B2Filters, type B2ImportRow, type B2Review,
} from "@/domain/b2/schema";
import { ShopError } from "@/server/shops/http";
import type { StoreFeedback } from "@/server/shops/activity";
import type { ShopConfig } from "@/domain/shops";
import { reviewTime } from "./review-time";

/** 新注册的门店可能从未发生顾客到店访问。 */
export function hasB2FeedbackTable(db: DatabaseSync): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='store_feedback'").get();
}

/** 关联经营者、门店、来源、原文和星级，拦截错配快照。店内没有记录时也允许管理平台评价。 */
export function b2FeedbackFrom(db: DatabaseSync): string {
  const internal = hasB2FeedbackTable(db) ? `
    SELECT visit,shop,payload,rowid AS ordinal,'internal_feedback' AS kind,NULL AS importer,NULL AS importedAt,
      json_extract(payload,'$.submitted') AS received FROM store_feedback
      WHERE json_extract(payload,'$.score') IN (1,2,3,4,5)
    UNION ALL` : "";
  return `FROM (${internal}
    SELECT id AS visit,shop,payload,rowid AS ordinal,'platform_review' AS kind,owner AS importer,imported AS importedAt,
      COALESCE(json_extract(payload,'$.submitted'),imported) AS received FROM b2_platform_reviews
  ) f JOIN shops s ON s.id=f.shop
  LEFT JOIN b2_reply_tasks t ON t.owner=s.owner AND t.shop=f.shop AND t.source_key='feedback:'||f.visit
  WHERE s.owner=? AND (f.importer IS NULL OR f.importer=s.owner)
    AND (t.id IS NULL OR (json_extract(t.payload,'$.mode')='feedback' AND json_extract(t.payload,'$.id')=t.id
      AND json_extract(t.payload,'$.shopId')=f.shop AND json_extract(t.payload,'$.review.shopId')=f.shop
      AND json_extract(t.payload,'$.review.id')=f.visit AND json_extract(t.payload,'$.review.sourceKind')=f.kind
      AND json_extract(t.payload,'$.review.score') IS json_extract(f.payload,'$.score')
      AND json_extract(t.payload,'$.review.text')=json_extract(f.payload,'$.text')
      AND (f.kind='internal_feedback' OR (
        json_extract(t.payload,'$.review.platform')=json_extract(f.payload,'$.platform')
        AND json_extract(t.payload,'$.review.platformShopId') IS json_extract(f.payload,'$.platformShopId')
        AND json_extract(t.payload,'$.review.platformReviewId') IS json_extract(f.payload,'$.platformReviewId')
        AND json_extract(t.payload,'$.review.originalUrl') IS json_extract(f.payload,'$.originalUrl')))))`;
}

/** 为本次工作台查询注册领域判断，计数、重点筛选和分页排序使用同一核实条件。 */
export function workspaceFilter(
  db: DatabaseSync, filters: B2Filters,
): { clause: string; values: (number | string)[]; risk: string } {
  db.function("b2_risk", { deterministic: true },
    /** 仅读取原评、草稿和持久化核实依据，未建任务时也能检查原评。 */
    (text: SQLOutputValue, draft: SQLOutputValue, needsHuman: SQLOutputValue): number =>
      Number(!!b2ContentRisk(String(text), String(draft ?? ""), !!needsHuman)),
  );
  db.function("b2_complaint", { deterministic: true },
    /** 记录原文投诉信号，独立于门店是否启用自动起草。 */
    (text: SQLOutputValue): number => Number(b2ComplaintSignal(String(text))),
  );
  const risk = `b2_risk(json_extract(f.payload,'$.text'), json_extract(t.payload,'$.draft'),
    json_extract(t.payload,'$.analysis.needsHuman')=1 OR json_array_length(t.payload,'$.questions')>0)`;
  const values: (number | string)[] = [];
  let clause = "";
  if (filters.importId) {
    clause += " AND f.kind='platform_review' AND json_extract(f.payload,'$.importId')=?";
    values.push(filters.importId);
  }
  if (filters.source === "internal_feedback") clause += " AND f.kind='internal_feedback'";
  else if (filters.source) {
    clause += " AND f.kind='platform_review' AND json_extract(f.payload,'$.platform')=?";
    values.push(filters.source);
  }
  const scores = filters.scores ?? filters.score;
  if (scores === "empty") clause += " AND 0";
  else if (scores) {
    // 统一旧版单选和多选。保留数值星级，用 none 区分无评分，分页前合并匹配。
    clause += " AND COALESCE(json_extract(f.payload,'$.score'),'none') IN (SELECT value FROM json_each(?))";
    values.push(JSON.stringify(scores.split(",").map(
      /** 只转换有效星级数值，保留无评分的查询标识。 */
      (score: string): number | "none" => score === "none" ? score : Number(score),
    )));
  }
  if (filters.days) {
    // 带钟点的评价按滚动窗口判断。日期精度的评价只要门店当日与窗口相交即可。
    const now = Date.now();
    const start = new Date(now - Number(filters.days) * 86_400_000).toISOString();
    const end = new Date(now).toISOString();
    clause += ` AND CASE WHEN length(f.received)=10 THEN f.received BETWEEN date(?, '+8 hours') AND date(?, '+8 hours')
      ELSE julianday(f.received) BETWEEN julianday(?) AND julianday(?) END`;
    values.push(start, end, start, end);
  }
  if (filters.priority) {
    clause += ` AND (json_extract(f.payload,'$.score') <= 2 OR b2_complaint(json_extract(f.payload,'$.text')) OR ${risk})`;
  }
  return { clause, values, risk };
}

/** 店内反馈编号来自底层访问号，旧记录没有快照编号时也能关联。 */
export function asReview(
  shopId: string, visit: string, payload: string, kind: string, importedAt?: SQLOutputValue,
): B2Review {
  if (kind === "platform_review") {
    const review = JSON.parse(payload) as B2Review & { importId?: string };
    delete review.importId;
    if (!review.submitted && typeof importedAt === "string") review.importedAt = importedAt;
    return review;
  }
  const feedback = JSON.parse(payload) as StoreFeedback;
  return {
    id: visit, shopId, shopName: feedback.shopName,
    sourceKind: "internal_feedback", sourceLabel: "店内反馈", text: feedback.text, contentKind: feedbackKind(feedback),
    score: feedback.score, submitted: feedback.submitted, pointLabel: feedback.pointLabel, itemName: feedback.itemName,
  };
}

/** 平台原评不会创建到店访问或自动起草任务，手动登记和同表重试可重复提交。 */
export interface B2ImportResult { added: number; duplicates: number; feedbackId?: string; importId?: string; }

/** 同平台、原评编号相同但仅一侧有分店编号时，商家须先核对归属。两个明确不同的分店不合并。 */
export function suspectedReviews(
  db: DatabaseSync, owner: string, shopId: string, rows: B2ImportRow[], mixedRefs?: ReadonlySet<string>,
): Set<B2ImportRow> {
  const suspected = new Set<B2ImportRow>();
  const ids = new Set<string>();
  const withBranch = new Set<string>(), withoutBranch = new Set<string>();
  // 表内行号和平台别名可能不同，链接也可能补出评价编号。按最终平台和原评编号核对整组。
  for (const row of rows) {
    if (!row.platformReviewId) continue;
    ids.add(row.platformReviewId);
    const key = row.platform + "/" + row.platformReviewId;
    if (row.platformShopId) withBranch.add(key);
    if (!row.platformShopId || (row.rowKey && mixedRefs?.has(row.rowKey))) withoutBranch.add(key);
  }
  if (!ids.size) return suspected;
  const existing = db.prepare(`SELECT json_extract(payload,'$.platform') AS platform,
    json_extract(payload,'$.platformReviewId') AS reviewId,json_extract(payload,'$.platformShopId') AS branch
    FROM b2_platform_reviews WHERE owner=? AND shop=? AND json_extract(payload,'$.platformReviewId')
      IN (SELECT value FROM json_each(?))`).all(owner, shopId, JSON.stringify([...ids]));
  const branches = new Map<string, Set<string>>();
  for (const prior of existing) {
    const key = prior.platform + "/" + prior.reviewId;
    const stores = branches.get(key) ?? new Set<string>();
    stores.add(String(prior.branch ?? ""));
    branches.set(key, stores);
  }
  for (const row of rows) {
    if (!row.platformReviewId) continue;
    const key = row.platform + "/" + row.platformReviewId;
    const stores = branches.get(key);
    const branch = row.platformShopId ?? "";
    const mixed = withBranch.has(key) && withoutBranch.has(key);
    if (mixed || (stores && !stores.has(branch) && (!branch || stores.has("")))) suspected.add(row);
  }
  return suspected;
}

/** 绑定编号和外部链接由导入接口解析，入库时再次在写锁下核对分店。 */
export function saveImportedReviews(
  db: DatabaseSync, owner: string, shopId: string, input: B2ImportRow[], expectedVersion?: number,
): B2ImportResult {
  const shop = db.prepare("SELECT config FROM shops WHERE owner=? AND id=?").get(owner, shopId);
  if (!shop) throw new ShopError(404, "找不到可管理的门店。");
  const { merchant, version } = JSON.parse(String(shop.config)) as ShopConfig;
  if (expectedVersion !== undefined && version !== expectedVersion) throw new ShopError(409, "门店资料已更改，请重新预览。");
  const rows = b2ImportRowSchema.array().min(1).max(5000).parse(input);
  const result: B2ImportResult = { added: 0, duplicates: 0 };
  const imported = new Date().toISOString();
  const read = db.prepare("SELECT id,payload FROM b2_platform_reviews WHERE owner=? AND shop=? AND source_key=?");
  const write = db.prepare("INSERT INTO b2_platform_reviews(id,owner,shop,source_key,payload,imported) VALUES(?,?,?,?,?,?)");
  const branches = new Map<string, string>();
  for (const target of merchant.reviewTargets ?? []) {
    if (target.poiId) branches.set(target.platform, target.poiId);
  }
  /** 先统一核对本批次的分店，避免缺少门店编号的行因顺序不同而无法去重。 */
  for (const { platform, platformShopId } of rows) {
    if (!platformShopId) continue;
    if (branches.has(platform) && branches.get(platform) !== platformShopId) {
      throw new ShopError(422, "平台门店编号不一致，请先核对当前分店。");
    }
    branches.set(platform, platformShopId);
  }
  for (const row of rows) {
    const { platform, originalUrl } = row;
    const link = originalUrl ? originalReviewLink(originalUrl) : undefined;
    if (originalUrl && (!link || link.platform !== platform || link.originalUrl !== originalUrl ||
      (link.platformReviewId && row.platformReviewId && link.platformReviewId !== row.platformReviewId))) {
      throw new ShopError(422, "原评价链接与当前平台、编号不匹配。");
    }
    // 表格保留预览时每行核实的分店归属，不能从另一编号的原评推断缺号行，重试时才会命中同一条。
    row.platformShopId = row.rowKey ? row.platformShopId ?? merchant.reviewTargets.find(
      /** 只有本店的已绑定平台门店可以补全缺号。 */ (target): boolean => target.platform === platform,
    )?.poiId : branches.get(platform);
    row.platformReviewId = link?.platformReviewId ?? row.platformReviewId;
  }
  if (suspectedReviews(db, owner, shopId, rows).size) {
    throw new ShopError(409, "同一评价编号缺少可核对的分店号，疑似重复。请核对后重新导入。");
  }
  for (const { platform, originalUrl, platformReviewId, platformShopId, score, text, rowKey, submitted: raw } of rows) {
    const submitted = reviewTime(raw);
    // 纯日期沿用旧版手动添加的去重键，存储和展示保留实际精度。
    const identityTime = submitted?.length === 10 ? new Date(submitted + "T00:00:00+08:00").toISOString() : submitted;
    /** 原视频、笔记下可有不同评论，不能把内容链接当作一条评论的唯一编号。 */
    const identity = platformReviewId ? ["id", platformReviewId] :
      rowKey ? ["row", rowKey] : ["manual", originalUrl, identityTime, score, text];
    const key = createHash("sha256").update(JSON.stringify([platform, platformShopId, ...identity])).digest("hex");
    const prior = read.get(owner, shopId, key);
    if (prior) {
      const saved = JSON.parse(String(prior.payload)) as B2Review;
      if (saved.text !== text || (score !== null && saved.score !== null && saved.score !== score) ||
        (saved.originalUrl && originalUrl && !originalReviewLink(originalUrl)?.platformReviewId && saved.originalUrl !== originalUrl)) {
        throw new ShopError(409, "相同平台编号的评价内容有差异，请核对原评后再导入。");
      }
      result.duplicates++;
      if (rows.length === 1) result.feedbackId = String(prior.id);
      continue;
    }
    const id = "platform:" + randomUUID();
    const review: B2Review = {
      id, shopId, shopName: merchant.name, sourceKind: "platform_review",
      sourceLabel: REVIEW_PLATFORM_PRESETS.find(option => option.id === platform)!.name,
      platform, platformShopId, platformReviewId, originalUrl, score, text, submitted, itemName: null, pointLabel: "",
    };
    // 在第一条新增时才分配导入编号。即使同一毫秒并发导入，也不会将重复项或其他批次带入回执。
    result.importId ??= randomUUID();
    write.run(id, owner, shopId, key, JSON.stringify({ ...review, importId: result.importId }), imported);
    result.added++;
    if (rows.length === 1) result.feedbackId = id;
  }
  return result;
}
