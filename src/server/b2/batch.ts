/** 商家按原评勾选后主动批量起草或跳过。写事务仅确认范围和版本，不持有模型请求。 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { b2BatchQuerySchema, b2BatchSchema, b2BatchState, type B2BatchProgress } from "@/domain/b2/schema";
import { transaction } from "@/server/shops/database";
import { ShopError } from "@/server/shops/http";
import { readBatchProgress } from "./batch-progress";
import { findOrCreateB2Task, saveTask, stopRun, storedTask, touch, withB2Db } from "./repository";

/** 单次查询仅返回进度和仍可重试的版本，不下发任务对话或评价内容。 */
export function getB2BatchProgress(owner: string, input: unknown): B2BatchProgress {
  const { shopId, batchId } = b2BatchQuerySchema.parse(input);
  return withB2Db(db => readBatchProgress(db, owner, shopId, batchId));
}

/** 只撤销本次批量起草持有的租约。已完成、单独接管或再次起草的任务保持不变。 */
function cancelBatch(db: DatabaseSync, owner: string, shopId: string, batchId: string): B2BatchProgress {
  const rows = db.prepare(`SELECT t.payload FROM b2_draft_batch_items b
    JOIN b2_reply_tasks t ON t.id=b.task JOIN shops s ON s.id=t.shop
    WHERE b.batch=? AND b.outcome IS NULL AND t.owner=? AND t.shop=? AND s.owner=t.owner`).all(batchId, owner, shopId);
  for (const row of rows) {
    const task = storedTask(String(row.payload));
    if (task.automation?.batchId !== batchId) continue;
    stopRun(task);
    touch(task);
    saveTask(db, owner, task);
  }
  return readBatchProgress(db, owner, shopId, batchId);
}

/** 同一批提交中发现任一版本或权限冲突即整体回滚。失败重试也需要原评、任务和正文版本。 */
export function applyB2Batch(owner: string, input: unknown) {
  const command = b2BatchSchema.parse(input);
  const { shopId, action } = command;
  return withB2Db(db => transaction(db, () => {
    if (action === "cancel") return { progress: cancelBatch(db, owner, shopId, command.batchId) };
    const batchId = action === "draft" ? randomUUID() : null;
    const insert = db.prepare("INSERT INTO b2_draft_batch_items(batch,task) VALUES(?,?)");
    const now = Date.now();
    const tasks = command.items.map(({ feedbackId, task: seen }) => {
      const task = findOrCreateB2Task(db, owner, shopId, feedbackId, !seen);
      if (seen && (seen.id !== task.id || seen.revision !== task.revision || seen.draftVersion !== task.draftVersion)) {
        throw new ShopError(409, "回复内容或状态已有更新，请刷新后重新核对。");
      }
      const state = b2BatchState(task.review, task);
      if (state === "blocked" || (action === "draft" && state !== "draft")) {
        throw new ShopError(409, "包含需单独处理或状态已变化的评价，请刷新后重新选择。");
      }
      if (batchId) {
        task.automation = { batchId, attempts: 0, nextAt: now };
        task.runError = null;
        insert.run(batchId, task.id);
      } else {
        task.decision = { kind: "skip", at: new Date(now).toISOString(), draftVersion: task.draftVersion, draft: task.draft };
      }
      touch(task);
      saveTask(db, owner, task);
      return task;
    });
    return batchId ? { tasks, batchId, progress: readBatchProgress(db, owner, shopId, batchId) } : { tasks };
  }));
}
