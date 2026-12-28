/** B2 新门店偏好、自动起草条件和按评价来源可用的写作设置。 */
import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { b2ComplaintSignal, b2PreferencesInputSchema, EMPTY_B2_PREFERENCES, type B2Preferences, type B2Review } from "@/domain/b2/schema";
import { B2_EXAMPLE_LIMIT } from "./context";

/** 登记新门店与首次进入工作台都可能先初始化偏好表。 */
export function ensurePreferenceTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS b2_reply_preferences (
    shop TEXT PRIMARY KEY REFERENCES shops(id), owner TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL)`);
}

/** 仅在创建新门店的事务中设置，不能因版本升级扩大已有门店的模型调用范围。 */
export function initializeNewShopReplyPreferences(db: DatabaseSync, owner: string, shopId: string): void {
  ensurePreferenceTable(db);
  db.prepare("INSERT INTO b2_reply_preferences(shop,owner,version,payload) VALUES(?,?,0,?)")
    .run(shopId, owner, JSON.stringify({ autoScores: [1, 2, 3], autoComplaints: true }));
}

/** 队列只需要自动起草授权，不能借认领任务提前读取写作样例和联系方式。 */
type AutoDraftScope = Pick<B2Preferences, "autoDraft" | "autoScores" | "autoComplaints">;

/** 只投影本店授权条件，旧设置和未建立设置的门店沿用领域默认值。 */
export function autoDraftScope(db: DatabaseSync, owner: string, shopId: string): AutoDraftScope {
  const row = db.prepare(`SELECT json_extract(payload,'$.autoDraft') AS enabled,
    json_extract(payload,'$.autoScores') AS scores, json_extract(payload,'$.autoComplaints') AS complaints
    FROM b2_reply_preferences WHERE shop=? AND owner=?`).get(shopId, owner);
  return {
    autoDraft: Boolean(row?.enabled ?? EMPTY_B2_PREFERENCES.autoDraft),
    autoScores: row?.scores == null ? EMPTY_B2_PREFERENCES.autoScores
      : b2PreferencesInputSchema.shape.autoScores.parse(JSON.parse(String(row.scores))),
    autoComplaints: Boolean(row?.complaints ?? EMPTY_B2_PREFERENCES.autoComplaints),
  };
}

/** 首次店内反馈的入队与重领只使用门店授权的星级和原文投诉信号。 */
export function autoDraftApplies(settings: AutoDraftScope, review: Pick<B2Review, "score" | "text">): boolean {
  if (!settings.autoDraft || review.score === null) return false;
  const scores = settings.autoScores ?? EMPTY_B2_PREFERENCES.autoScores;
  return !!scores?.includes(review.score) || (!!settings.autoComplaints && b2ComplaintSignal(review.text));
}

/** 只对可被本来源读取的设置变更撤销旧运行。公开评价不提供门店联系渠道。 */
export function writingPreferences(
  preferences: B2Preferences,
  source: B2Review["sourceKind"],
): Pick<B2Preferences, "voice" | "examples"> & { contact?: string } {
  return {
    voice: preferences.voice,
    examples: preferences.examples.slice(0, B2_EXAMPLE_LIMIT),
    ...(source === "internal_feedback" ? { contact: preferences.contact } : {}),
  };
}
