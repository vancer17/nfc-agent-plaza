/** 经营工作台的评价回复投影。与 B2 共用归属、内部反馈和历史条件，界面只接收状态与数量。 */
import "server-only";
import { b2Status, type B2Status } from "@/domain/b2/schema";
import { resolveShopScope } from "@/domain/shop-scope";
import { withShopDb } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import {
  B2_FEEDBACK_FROM, B2_HISTORY, ensureB2Tables, hasB2FeedbackTable, isExpiredB2Run, storedTask,
} from "./repository";

/** 只读场景沿用任务状态判定，过期的手动生成可以重试，实际回收由任务仓储处理。 */
function replyStatus(payload: string): B2Status {
  const task = storedTask(payload);
  return isExpiredB2Run(task) ? "failed" : b2Status(task);
}

/** 按已展示的反馈编号一次读取相关任务。反馈编号是 store_feedback 的主键，查询仍核对门店归属。 */
export function feedbackReplyStates(owner: string, feedbackIds: readonly string[]): Map<string, B2Status> {
  const states = new Map<string, B2Status>();
  if (!feedbackIds.length) return states;
  return withShopDb(/** 仅处理本页已有关联任务的内部反馈，未创建任务的记录保留默认入口。 */ db => {
    if (!hasB2FeedbackTable(db)) return states;
    ensureB2Tables(db);
    const query = db.prepare(`SELECT f.visit, t.payload ${B2_FEEDBACK_FROM}
      AND t.id IS NOT NULL AND f.visit IN (SELECT value FROM json_each(?))`);
    for (const row of query.iterate(owner, JSON.stringify(feedbackIds))) {
      states.set(String(row.visit), replyStatus(String(row.payload)));
    }
    return states;
  });
}

/** 待确认数量包括需核实的草稿，不含排队、失败、未起草和已处理的反馈。不受工作区分页限制。 */
export function countReadyReplies(owner: string, scope: { shop?: string; scope?: string }, headers: Headers): number {
  return withShopDb(/** 解析显式门店或经营页记住的范围，旧会话的门店偏好不能跨经营者生效。 */ db => {
    const shops = db.prepare("SELECT id FROM shops WHERE owner=?").all(owner)
      .map(/** 范围解析不需要门店配置。 */ row => ({ id: String(row.id) }));
    const selected = resolveShopScope(scope, shops, headers);
    if (selected.type === "invalid") throw new ShopError(404, "找不到可管理的门店。");
    if (selected.type === "none" || !hasB2FeedbackTable(db)) return 0;
    ensureB2Tables(db);
    const single = selected.type === "single";
    // 仅统计有稿且没有运行、重试、错误或决定的任务，避免把全店的对话与快照载入内存。
    const row = db.prepare(`SELECT COUNT(*) AS count ${B2_FEEDBACK_FROM}
      AND t.id IS NOT NULL AND NOT ${B2_HISTORY} ${single ? "AND f.shop=?" : ""}
      AND json_extract(t.payload,'$.run') IS NULL AND json_extract(t.payload,'$.automation') IS NULL
      AND COALESCE(json_extract(t.payload,'$.runError'),'')=''
      AND length(trim(json_extract(t.payload,'$.draft')))>0`).get(owner, ...(single ? [selected.shopId] : []));
    return Number(row?.count ?? 0);
  });
}
