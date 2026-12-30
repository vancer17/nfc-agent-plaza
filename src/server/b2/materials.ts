/**
 * B2 单轮写作资料查询。调用方在同一 SQLite 快照中先核验运行与经营者，
 * 门店、原评和平台均来自该任务，查询仅返回所选公开字段、样例或有限的反馈片段。
 */
import "server-only";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { EMPTY_B2_PREFERENCES, type B2Task } from "@/domain/b2/schema";
import { ShopError } from "@/server/shops/http";
import {
  B2_FEEDBACK_EXCERPT, B2_FEEDBACK_WINDOW, B2_STORE_ITEM_LIMIT, examplesQuerySchema, feedbackQuerySchema,
  type B2ReplyMaterials, type ExamplesQuery, type FeedbackQuery, type FeedbackResult, type ReplyExample,
  type StoreContext, type StoreQuery,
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
export function replyStyle(db: DatabaseSync, owner: string, shopId: string): Pick<B2ReplyMaterials, "voice" | "hasMerchantExamples"> {
  const row = db.prepare(`SELECT json_extract(payload,'$.voice') AS voice, json_array_length(payload,'$.examples') AS total
    FROM b2_reply_preferences WHERE owner=? AND shop=?`).get(owner, shopId);
  return { voice: text(row?.voice ?? EMPTY_B2_PREFERENCES.voice), hasMerchantExamples: Number(row?.total) > 0 };
}

/** 仅在实际使用门店配置时读取版本，以便配置更新后复核本轮已用字段。 */
export function storeVersion(db: DatabaseSync, owner: string, shopId: string): number {
  const row = db.prepare(`SELECT json_extract(config,'$.version') AS version FROM shops
    WHERE owner=? AND id=? AND json_extract(config,'$.merchant.id')=id`).get(owner, shopId);
  if (!row) throw new ShopError(404, "找不到本店的回复资料。");
  if (typeof row.version !== "number") throw new Error("门店配置缺少版本。");
  return row.version;
}

/** 只有工具查询和门店更新事务中的配置列允许拼入 SQL。 */
type ConfigColumn = "config" | "OLD.config" | "NEW.config";

/** 对同一份公开字段投影做读取和变更判断，照片、点位及评价项更新不撤销生成记录。 */
function profile(config: ConfigColumn): string {
  return `json_extract(${config},'$.merchant.name','$.merchant.categoryLabel','$.merchant.description','$.merchant.address')`;
}

/** 营业时间独立于门店简介，工具只取所选组。 */
function hours(config: ConfigColumn): string {
  return `json_extract(${config},'$.merchant.businessHours')`;
}

/** 项目按配置顺序对照公开文案。交付后不保存检索词，文案增删、改动或重排都撤销该组依据。 */
function publicItems(config: ConfigColumn): string {
  return `(SELECT json_group_array(json_array(name,description)) FROM (
    SELECT ${itemColumns} FROM json_each(${config},'$.items') i ORDER BY i.key))`;
}

/** 项目工具及变更判断共用的公开列。 */
const itemColumns = "json_extract(i.value,'$.name') AS name, json_extract(i.value,'$.description') AS description";

/** 与门店写入同事务撤销已变更的生成依据，旧审校字段只在尚未改写的存量任务上有效。 */
export function ensureStoreDraftGuard(db: DatabaseSync): void {
  // 使用新名称让已有库安装新规则。回退时旧触发器仍可工作，先失效的记录不会重复推进版本。
  // 旧程序重新生成时会保留未知的新字段。过期记录不得撤销后来那版稿件的说明和资格。
  const record = "CASE WHEN json_type(payload,'$.generatedDraft') IS NULL THEN '$.reviewedDraft' ELSE '$.generatedDraft' END";
  const fields = `(${record}) || '.fields'`;
  const used = `json_array_length(payload,${fields})>0`;
  db.exec(`CREATE INDEX IF NOT EXISTS b2_store_drafts ON b2_reply_tasks(owner,shop) WHERE ${used};
    CREATE TRIGGER IF NOT EXISTS b2_store_draft_change AFTER UPDATE OF config ON shops BEGIN
      UPDATE b2_reply_tasks SET updated=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        payload=json_set(json_remove(payload,'$.reviewedDraft'),'$.generatedDraft',NULL,'$.replyNote','',
          '$.revision',json_extract(payload,'$.revision')+1,'$.updatedAt',strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      WHERE owner=NEW.owner AND shop=NEW.id AND ${used}
        AND json_extract(payload,(${record}) || '.revision')=json_extract(payload,'$.revision')
        AND json_extract(payload,(${record}) || '.draftVersion')=json_extract(payload,'$.draftVersion')
        AND EXISTS (SELECT 1 FROM json_each(payload,${fields}) WHERE value IN (
          SELECT 'profile' WHERE ${profile("OLD.config")} IS NOT ${profile("NEW.config")}
          UNION ALL SELECT 'hours' WHERE ${hours("OLD.config")} IS NOT ${hours("NEW.config")}
          UNION ALL SELECT 'items' WHERE ${publicItems("OLD.config")} IS NOT ${publicItems("NEW.config")}
        ));
    END;`);
}

/** 仅查询已获准的字段。项目按配置顺序做短词字面匹配，不返回项目编号、图片或评价选项。 */
export function storeFields(db: DatabaseSync, owner: string, shopId: string, { fields, terms }: StoreQuery): StoreContext {
  const result: StoreContext = {};
  const columns: string[] = [];
  if (fields.includes("profile")) columns.push(profile("config") + " AS profile");
  if (fields.includes("hours")) columns.push(hours("config") + " AS hours");
  if (columns.length) {
    const row = db.prepare(`SELECT ${columns.join(",")} FROM shops WHERE owner=? AND id=?`).get(owner, shopId);
    if (!row) throw new ShopError(404, "找不到本店的回复资料。");
    if (fields.includes("profile")) {
      const [name, category, description, address]: SQLOutputValue[] = JSON.parse(text(row.profile));
      result.profile = { name: text(name), category: text(category), description: text(description), address: text(address) };
    }
    if (fields.includes("hours")) result.hours = text(row.hours);
  }
  if (fields.includes("items")) {
    // 多取一条匹配项目区分恰好取完与仍有余项。余项标记也参与提交前的配置复核。
    const rows = db.prepare(`SELECT ${itemColumns}
      FROM shops s, json_each(s.config,'$.items') i WHERE s.owner=? AND s.id=?
        AND (? OR EXISTS (SELECT 1 FROM json_each(?) WHERE instr(lower(name||' '||description), lower(value))>0))
      ORDER BY i.key LIMIT ?`).all(owner, shopId, Number(!terms?.length), JSON.stringify(terms ?? []), B2_STORE_ITEM_LIMIT + 1);
    result.hasMoreItems = rows.length > B2_STORE_ITEM_LIMIT;
    result.items = rows.slice(0, B2_STORE_ITEM_LIMIT).map(
      /** 项目回执仅包含公开文案。 */ (row: MaterialRow): NonNullable<StoreContext["items"]>[number] =>
        ({ name: text(row.name), description: text(row.description) }),
    );
  }
  return result;
}

/** 先取商家样例，剩余额度再查同店同来源实际回复或旧确认稿。平台原评只参考同平台。 */
export function replyExamples(
  db: DatabaseSync, owner: string, task: B2Task, input: ExamplesQuery,
  onApproval: (id: string, version: number) => void,
): ReplyExample[] {
  const { limit } = examplesQuerySchema.parse(input);
  const { id, shopId, review } = task;
  const merchant = db.prepare(`SELECT sample.value AS body FROM b2_reply_preferences p, json_each(p.payload,'$.examples') sample
    WHERE p.owner=? AND p.shop=? ORDER BY sample.key LIMIT ?`).all(owner, shopId, limit);
  const examples = merchant.map(/** 保留商家设置中的顺序。 */ (row: MaterialRow): ReplyExample => ({ source: "merchant", text: text(row.body) }));
  if (examples.length === limit) return examples;
  // 与任务回读共用旧版快照规则，显式空快照不能用后来的编辑补全。
  db.function("b2_legacy_reply", { deterministic: true }, legacyRepliedDraft);
  const history = db.prepare(`SELECT t.id, json_extract(t.payload,'$.approvedVersion') AS version,
    json_extract(t.payload,'$.manuallyRepliedAt') IS NOT NULL AS replied,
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
  for (const row of history) {
    if (!row.replied) onApproval(text(row.id), Number(row.version));
    examples.push({ source: row.replied ? "replied" : "approved", text: text(row.body) });
  }
  return examples;
}

/** 同一快照中先限定其他有评分的店内反馈，再统计字面命中。计数仅描述本次查询。 */
export function relatedFeedback(db: DatabaseSync, task: B2Task, input: FeedbackQuery): FeedbackResult {
  const { terms, limit } = feedbackQuerySchema.parse(input);
  // visit 是原反馈主键。每行只取最早命中位置，多词命中不重复计数，同文的不同反馈各保留一次。
  // 左连接保证零命中也有统计行。只把首个匹配词前四十字起的有限片段带出数据库。
  const rows = db.prepare(`WITH recent AS (
    SELECT json_extract(payload,'$.text') AS body, json_extract(payload,'$.submitted') AS submitted, rowid AS ordinal
    FROM store_feedback WHERE shop=:shop AND visit<>:current AND json_extract(payload,'$.score') IN (1,2,3,4,5)
    ORDER BY submitted DESC,ordinal DESC LIMIT :window
  ), matches AS MATERIALIZED (
    SELECT body,submitted,ordinal, (SELECT min(nullif(instr(lower(body),lower(value)),0)) FROM json_each(:terms)) AS hit FROM recent
  ), excerpts AS (
    SELECT body,submitted,ordinal,max(1,hit-40) AS firstChar FROM matches WHERE hit IS NOT NULL
  ) SELECT scanned,matched,substr(body,firstChar,:size) AS excerpt,firstChar>1 OR length(body)>:size AS truncated
    FROM (SELECT count(*) AS scanned,count(hit) AS matched FROM matches)
    LEFT JOIN excerpts ON 1 ORDER BY submitted DESC,ordinal DESC LIMIT :limit`).all({
    shop: task.shopId, current: task.review.id, window: B2_FEEDBACK_WINDOW, terms: JSON.stringify(terms),
    size: B2_FEEDBACK_EXCERPT, limit,
  });
  const scanned = Number(rows[0].scanned), matched = Number(rows[0].matched);
  const excerpts: FeedbackResult["excerpts"] = [];
  for (const row of rows) {
    if (row.excerpt !== null) excerpts.push({ text: text(row.excerpt), truncated: Boolean(row.truncated) });
  }
  return { scanned, matched, returned: excerpts.length, hasMore: matched > excerpts.length, excerpts };
}
