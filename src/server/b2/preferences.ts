/** B2 新门店初始偏好与自动起草条件。只读旧数据时沿用原有范围。 */
import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { b2ContentFlag, EMPTY_B2_PREFERENCES, type B2Preferences, type B2Review } from "@/domain/b2/schema";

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

/** 仅做自动排队和重点提示，不修改顾客星级或将提示视为已核实事件。 */
export function needsAttention(text: string, draft = ""): boolean {
  return !!b2ContentFlag(text, draft) || /投诉|差评|建议|希望.{0,8}(?:改|提升|加强|注意|缩短)|改进|有待|不满|不太好|失望|不好|不行|不推荐|不干净|不新鲜|太差|很差|太慢|有点慢|等.{0,6}(?:太久|太长|好久)|排队久|漏单|弄错/u.test(
    text.normalize("NFKC").replace(/\s+/gu, ""),
  );
}

/** 只自动处理首次提交的店内反馈，导入记录即使在范围内也由经营者手动选择。 */
export function autoDraftApplies(settings: B2Preferences, review: Pick<B2Review, "score" | "text">): boolean {
  return !!settings.autoDraft && ((review.score !== null &&
    (settings.autoScores ?? EMPTY_B2_PREFERENCES.autoScores!).includes(review.score)) ||
    (!!settings.autoComplaints && needsAttention(review.text)));
}
