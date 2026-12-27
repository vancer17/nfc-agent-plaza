/** B2 自动起草队列。沿用回复任务主键和租约，只有新增的真实内部反馈可在原事务中排队。 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { B2Task } from "@/domain/b2/schema";
import { transaction, withShopDb } from "@/server/shops/database";
import {
  B2_RUN_LEASE_MS, ensureB2Tables, findOrCreateB2Task, preferencesFromDb, saveTask, storedTask, touch,
} from "./repository";

/** 多实例共享上限，单店至多一条同时执行。每次领取包含一次起草与独立审校。 */
const maxConcurrent = 2;
const maxAttempts = 3;

/** 在访问事务内读取当时的归属和偏好，避免开关变更后补跑旧反馈。 */
export function enqueueB2Draft(db: DatabaseSync, shopId: string, feedbackId: string): void {
  const owner = db.prepare("SELECT owner FROM shops WHERE id=?").get(shopId)?.owner;
  if (typeof owner !== "string") return;
  ensureB2Tables(db);
  if (!preferencesFromDb(db, owner, shopId).autoDraft) return;
  const task = findOrCreateB2Task(db, owner, shopId, feedbackId);
  if (task.revision !== 1 || task.automation || task.draftVersion || task.run || task.decision || task.manuallyRepliedAt) return;
  task.automation = { attempts: 0, nextAt: Date.now() };
  saveTask(db, owner, task);
}

/** 运行编号是迟到结果的提交凭证；不把后台任务伪装成商家输入。 */
export interface B2Claim {
  owner: string;
  task: B2Task;
  runId: string;
}

/** 自动任务超出次数、缺少配置或审校失败后留给商家手动重试。 */
function stop(task: B2Task, message: string): void {
  task.run = null;
  task.automation = null;
  task.runError = message;
  task.messages.push({ id: randomUUID(), role: "assistant", kind: "error", content: message, createdAt: new Date().toISOString() });
}

/** 通过仅包含待调度任务的索引查找，用写事务复核全局和单店并发及过期租约。 */
export function claimB2Draft(): B2Claim | null {
  return withShopDb(/** 无待办时只读索引，避免占用写锁。 */ (db): B2Claim | null => {
    ensureB2Tables(db);
    const due = "json_extract(payload,'$.automation.nextAt')";
    const pending = due + " IS NOT NULL";
    if (!db.prepare(`SELECT 1 FROM b2_reply_tasks WHERE ${pending} AND ${due} <= ? LIMIT 1`).get(Date.now())) return null;
    return transaction(db, /** 领取和写入运行凭证不可分割。 */ (): B2Claim | null => {
      const now = Date.now();
      const active = `SELECT shop FROM b2_reply_tasks WHERE ${pending} AND ${due} > ? AND json_extract(payload,'$.run.id') IS NOT NULL`;
      const row = db.prepare(`WITH busy AS (${active})
        SELECT owner,shop,payload FROM b2_reply_tasks
        WHERE ${pending} AND ${due} <= ? AND (SELECT COUNT(*) FROM busy) < ?
          AND shop NOT IN (SELECT shop FROM busy)
        ORDER BY ${due},rowid LIMIT 1`).get(now, now, maxConcurrent);
      if (!row) return null;
      const owner = String(row.owner);
      const task = storedTask(String(row.payload));
      const auto = task.automation;
      if (!auto) return null;
      const matches = db.prepare("SELECT 1 FROM shops WHERE owner=? AND id=?").get(owner, task.shopId);
      if (!matches || task.shopId !== row.shop || task.mode !== "feedback" || task.review.sourceKind !== "internal_feedback" ||
        task.draftVersion || task.draft || task.decision || task.manuallyRepliedAt || !preferencesFromDb(db, owner, task.shopId).autoDraft) {
        task.automation = null;
        task.run = null;
      } else if (auto.attempts >= maxAttempts) {
        stop(task, "自动起草中断，请手动重试。");
      } else {
        task.run = { id: randomUUID(), startedAt: new Date(now).toISOString() };
        task.runError = null;
        task.automation = { attempts: auto.attempts + 1, nextAt: now + B2_RUN_LEASE_MS };
      }
      touch(task);
      saveTask(db, owner, task);
      return task.run ? { owner, task, runId: task.run.id } : null;
    });
  });
}

/** 只对尚持有当前自动租约的临时错误退避重试，不覆盖已停止、已审核或已编辑的内容。 */
export function releaseB2Draft(claim: B2Claim, message: string, transient: boolean): void {
  withShopDb(/** 短连接重新核对当前租约。 */ db => transaction(db, /** 失败、退避和次数共用一次持久化。 */ (): void => {
    const row = db.prepare("SELECT payload FROM b2_reply_tasks WHERE owner=? AND id=?").get(claim.owner, claim.task.id);
    if (!row) return;
    const task = storedTask(String(row.payload));
    if (!task.automation || task.run?.id !== claim.runId) return;
    const { attempts } = task.automation;
    if (transient && attempts < maxAttempts) {
      task.run = null;
      task.automation.nextAt = Date.now() + 5000 * 2 ** (attempts - 1);
    } else stop(task, message);
    touch(task);
    saveTask(db, claim.owner, task);
  }));
}
