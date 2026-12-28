/**
 * B2 单轮写作资料查询。调用方在同一 SQLite 快照中先核验运行与经营者，
 * 门店、原评和平台均来自该任务，查询只返回模型所需的公开字段或样例正文。
 */
import "server-only";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { EMPTY_B2_PREFERENCES, type B2Task } from "@/domain/b2/schema";
import { ShopError } from "@/server/shops/http";
import {
  examplesQuerySchema, feedbackQuerySchema, type B2ReplyMaterials, type ExamplesQuery, type FeedbackQuery,
  type ReplyExample, type StoreContext, type StoreQuery,
} from "./context";
import { b2FeedbackFrom } from "./review-source";

/** SQLite 只回传 SELECT 中显式投影的字段，业务文本在读取处校验。 */
type MaterialRow = Record<string, SQLOutputValue>;

/** 已配置的文本字段损坏时终止查询，避免把异常值当作可引用的门店依据。 */
function text(value: SQLOutputValue): string {
  if (typeof value !== "string") throw new Error("回复资料中的文本字段无效。");
  return value;
}

/** 只有旧记录完全缺少回复快照时才可调用。已知登记版本与当前稿不同则无法还原原文。 */
export function legacyRepliedDraft(
  draft: SQLOutputValue, draftVersion: SQLOutputValue, repliedVersion: SQLOutputValue | undefined,
): string {
  return repliedVersion == null || repliedVersion === draftVersion ? text(draft) : "";
}

/** 起草前只取语气和商家样例是否存在，样例正文和其他顾客记录均按需查询。 */
export function replyStyle(db: DatabaseSync, owner: string, shopId: string): Pick<B2ReplyMaterials, "voice" | "hasExamples"> {
  const row = db.prepare(`SELECT json_extract(payload,'$.voice') AS voice, json_array_length(payload,'$.examples') AS total
    FROM b2_reply_preferences WHERE owner=? AND shop=?`).get(owner, shopId);
  return { voice: text(row?.voice ?? EMPTY_B2_PREFERENCES.voice), hasExamples: Number(row?.total) > 0 };
}

/** 仅在实际使用门店配置时读取版本，以便配置更新后复核本轮已用字段。 */
export function storeVersion(db: DatabaseSync, owner: string, shopId: string): number {
  const row = db.prepare(`SELECT json_extract(config,'$.version') AS version FROM shops
    WHERE owner=? AND id=? AND json_extract(config,'$.merchant.id')=id`).get(owner, shopId);
  if (!row) throw new ShopError(404, "找不到本店的回复资料。");
  if (typeof row.version !== "number") throw new Error("门店配置缺少版本。");
  return row.version;
}

/** 仅查询已获准的字段。项目按配置顺序做短词字面匹配，不返回项目编号、图片或评价选项。 */
export function storeFields(db: DatabaseSync, owner: string, shopId: string, { fields, terms }: StoreQuery): StoreContext {
  const result: StoreContext = {};
  const columns: string[] = [];
  if (fields.includes("profile")) columns.push(`json_extract(config,'$.merchant.name') AS name,
    json_extract(config,'$.merchant.categoryLabel') AS category, json_extract(config,'$.merchant.description') AS description,
    json_extract(config,'$.merchant.address') AS address`);
  if (fields.includes("hours")) columns.push("json_extract(config,'$.merchant.businessHours') AS hours");
  if (columns.length) {
    const row = db.prepare(`SELECT ${columns.join(",")} FROM shops WHERE owner=? AND id=?`).get(owner, shopId);
    if (!row) throw new ShopError(404, "找不到本店的回复资料。");
    if (fields.includes("profile")) result.profile = {
      name: text(row.name), category: text(row.category), description: text(row.description), address: text(row.address),
    };
    if (fields.includes("hours")) result.hours = text(row.hours);
  }
  if (fields.includes("items")) {
    const rows = db.prepare(`SELECT json_extract(i.value,'$.name') AS name, json_extract(i.value,'$.description') AS description
      FROM shops s, json_each(s.config,'$.items') i WHERE s.owner=? AND s.id=?
        AND (? OR EXISTS (SELECT 1 FROM json_each(?) WHERE instr(lower(name||' '||description), lower(value))>0))
      ORDER BY i.key LIMIT 12`).all(owner, shopId, Number(!terms?.length), JSON.stringify(terms ?? []));
    result.items = rows.map(/** 项目回执仅包含公开文案。 */ (row: MaterialRow): NonNullable<StoreContext["items"]>[number] =>
      ({ name: text(row.name), description: text(row.description) }));
  }
  if (fields.includes("contact")) {
    const row = db.prepare("SELECT json_extract(payload,'$.contact') AS contact FROM b2_reply_preferences WHERE owner=? AND shop=?")
      .get(owner, shopId);
    result.contact = text(row?.contact ?? EMPTY_B2_PREFERENCES.contact);
  }
  return result;
}

/** 先取商家样例，剩余额度再查同店同来源实际回复或旧确认稿。平台原评只参考同平台。 */
export function replyExamples(db: DatabaseSync, owner: string, task: B2Task, input: ExamplesQuery): ReplyExample[] {
  const { limit } = examplesQuerySchema.parse(input);
  const { id, shopId, review } = task;
  const merchant = db.prepare(`SELECT sample.value AS body FROM b2_reply_preferences p, json_each(p.payload,'$.examples') sample
    WHERE p.owner=? AND p.shop=? ORDER BY sample.key LIMIT ?`).all(owner, shopId, limit);
  const examples = merchant.map(/** 保留商家设置中的顺序。 */ (row: MaterialRow): ReplyExample => ({ source: "merchant", text: text(row.body) }));
  if (examples.length === limit) return examples;
  // 与任务回读共用旧版快照规则，显式空快照不能用后来的编辑补全。
  db.function("b2_legacy_reply", { deterministic: true }, legacyRepliedDraft);
  const history = db.prepare(`SELECT json_extract(t.payload,'$.manuallyRepliedAt') IS NOT NULL AS replied,
    CASE WHEN json_extract(t.payload,'$.manuallyRepliedAt') IS NULL THEN json_extract(t.payload,'$.draft')
      WHEN json_type(t.payload,'$.repliedDraft') IS NULL THEN b2_legacy_reply(json_extract(t.payload,'$.draft'),
        json_extract(t.payload,'$.draftVersion'),json_extract(t.payload,'$.repliedDraftVersion'))
      ELSE json_extract(t.payload,'$.repliedDraft') END AS body
    ${b2FeedbackFrom(db)} AND t.shop=? AND t.id<>? AND f.kind=?
      AND (f.kind='internal_feedback' OR json_extract(f.payload,'$.platform')=?)
      AND (replied OR (json_extract(t.payload,'$.approvedVersion')=json_extract(t.payload,'$.draftVersion')
        AND json_extract(t.payload,'$.draftVersion')>0)) AND length(trim(body))>0
    ORDER BY t.updated DESC,t.rowid DESC LIMIT ?`)
    .all(owner, shopId, id, review.sourceKind, review.platform ?? null, limit - examples.length);
  for (const row of history) examples.push({ source: row.replied ? "replied" : "approved", text: text(row.body) });
  return examples;
}

/** 先固定最近三十条其他店内反馈，从首个匹配词前四十字起取至多一百二十字，不返回原评编号。 */
export function relatedFeedback(db: DatabaseSync, task: B2Task, input: FeedbackQuery): string[] {
  const { terms, limit } = feedbackQuerySchema.parse(input);
  const rows = db.prepare(`WITH recent AS (
    SELECT json_extract(payload,'$.text') AS body, json_extract(payload,'$.submitted') AS submitted, rowid AS ordinal
    FROM store_feedback WHERE shop=? AND visit<>? AND json_extract(payload,'$.score') IN (1,2,3,4,5)
    ORDER BY submitted DESC,ordinal DESC LIMIT 30
  ), matches AS (
    SELECT body,submitted,ordinal, (SELECT min(nullif(instr(lower(body),lower(value)),0)) FROM json_each(?)) AS hit FROM recent
  ) SELECT substr(body,max(1,hit-40),120) AS excerpt FROM matches WHERE hit IS NOT NULL
    ORDER BY submitted DESC,ordinal DESC LIMIT ?`).all(task.shopId, task.review.id, JSON.stringify(terms), limit);
  return rows.map(/** 结果严格按原反馈时间排序。 */ (row: MaterialRow): string => text(row.excerpt));
}
