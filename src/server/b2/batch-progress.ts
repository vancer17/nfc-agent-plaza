/** 批次只记录任务关系和终态。正文、运行租约和人工审核仍以评价任务为准。 */
import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { b2BatchState, type B2BatchProgress, type B2Task } from "@/domain/b2/schema";
import { ShopError } from "@/server/shops/http";

/** 同一任务最多归属一个未完成的手动批次。重试创建新批次，不会改写旧批次的统计。 */
export function ensureBatchTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS b2_draft_batch_items (
    batch TEXT NOT NULL, task TEXT NOT NULL REFERENCES b2_reply_tasks(id) ON DELETE CASCADE,
    outcome TEXT CHECK(outcome IN ('ready','failed','cancelled')), revision INTEGER,
    PRIMARY KEY(batch,task));
    CREATE UNIQUE INDEX IF NOT EXISTS b2_draft_active ON b2_draft_batch_items(task) WHERE outcome IS NULL;`);
}

/** 任务失去租约时同步写入结果。只有生成完成入口可以确认成功，人工编辑和接管均按取消计算。 */
export function syncBatchOutcome(db: DatabaseSync, task: B2Task, generated: boolean): void {
  if (task.automation?.batchId) return;
  const outcome = generated ? "ready" : task.runError ? "failed" : "cancelled";
  db.prepare("UPDATE b2_draft_batch_items SET outcome=?,revision=? WHERE task=? AND outcome IS NULL")
    .run(outcome, task.revision, task.id);
}

/** 只从当前经营者的门店读取进度。失败任务必须仍是同一版本才可直接重试。 */
export function readBatchProgress(db: DatabaseSync, owner: string, shopId: string, batchId: string): B2BatchProgress {
  const rows = db.prepare(`SELECT b.outcome,b.revision,
    CASE WHEN b.outcome='failed' OR b.outcome IS NULL THEN t.payload END AS payload
    FROM b2_draft_batch_items b JOIN b2_reply_tasks t ON t.id=b.task JOIN shops s ON s.id=t.shop
    WHERE b.batch=? AND t.owner=? AND t.shop=? AND s.owner=t.owner ORDER BY b.rowid`).all(batchId, owner, shopId);
  if (!rows.length) throw new ShopError(404, "找不到本店的起草批次。");
  const result: B2BatchProgress = { batchId, total: rows.length, queued: 0, running: 0, ready: 0, failed: 0, cancelled: 0 };
  for (const row of rows) {
    if (row.outcome === "ready" || row.outcome === "cancelled") {
      result[row.outcome]++;
      continue;
    }
    const task = JSON.parse(String(row.payload)) as B2Task;
    if (row.outcome === "failed") {
      result.failed++;
      if (row.revision === task.revision && b2BatchState(task.review, task) === "draft") {
        (result.retryItems ??= []).push({ feedbackId: task.review.id, task: {
          id: task.id, revision: task.revision, draftVersion: task.draftVersion,
        } });
      }
    } else if (task.run) result.running++;
    else result.queued++;
  }
  return result;
}

/** 翻页、过滤或刷新时恢复该店仍有未完成任务的批次。 */
export function activeBatchProgress(db: DatabaseSync, owner: string, shopId: string): B2BatchProgress[] {
  const rows = db.prepare(`SELECT b.batch FROM b2_draft_batch_items b JOIN b2_reply_tasks t ON t.id=b.task
    WHERE b.outcome IS NULL AND t.owner=? AND t.shop=? GROUP BY b.batch ORDER BY min(b.rowid)`).all(owner, shopId);
  return rows.map(row => readBatchProgress(db, owner, shopId, String(row.batch)));
}
