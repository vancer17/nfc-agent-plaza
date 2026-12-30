/** B2 后台起草队列。自动起草仅处理新增店内反馈，手动批次以已入队的同店任务为准。 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { b2TaskRisk, type B2Task } from "@/domain/b2/schema";
import { syncBatchOutcome } from "./batch-progress";
import { autoDraftApplies, autoDraftScope } from "./preferences";
import { transaction, withShopDb } from "@/server/shops/database";
import {
  B2_RUN_LEASE_MS, activeB2Run, ensureB2Tables, findB2Task, findOrCreateB2Task, matchesB2Batch,
  recordB2Failure, saveTask, type GenerationContext, stopRun, storedTask, touch,
} from "./repository";

/** 多实例共享上限，单店至多一条同时执行。每次领取至多启动一次写作工具循环。 */
const maxConcurrent = 2;
const maxAttempts = 3;

/** 在访问事务内读取当时的归属和偏好，避免开关变更后补跑旧反馈。 */
export function enqueueB2Draft(db: DatabaseSync, shopId: string, feedbackId: string): void {
  const owner = db.prepare("SELECT owner FROM shops WHERE id=?").get(shopId)?.owner;
  if (typeof owner !== "string") return;
  ensureB2Tables(db);
  const settings = autoDraftScope(db, owner, shopId);
  if (!settings.autoDraft) return;
  const row = db.prepare("SELECT payload FROM store_feedback WHERE shop=? AND visit=?").get(shopId, feedbackId);
  if (!row || !autoDraftApplies(settings, JSON.parse(String(row.payload)))) return;
  const task = findOrCreateB2Task(db, owner, shopId, feedbackId);
  if (task.revision !== 1 || task.automation || task.draftVersion || task.run || task.request || task.decision || task.manuallyRepliedAt) return;
  task.automation = { attempts: 0, nextAt: Date.now() };
  saveTask(db, owner, task);
}

/** 运行编号是迟到结果的提交凭证；不把后台任务伪装成商家输入。 */
export interface B2Claim {
  owner: string;
  task: B2Task;
  runId: string;
  /** 自本次允许领取、重试或重领起算，不把退避间隔计为排队。 */
  queueWaitMs: number;
}

/** 后台不接管详情改写。显式勾选的批次独立于自动范围，仍需复核批次与风险。 */
function eligible(db: DatabaseSync, owner: string, task: B2Task): boolean {
  if (task.mode !== "feedback" || task.draft || task.request || task.decision || task.manuallyRepliedAt) return false;
  if (!matchesB2Batch(db, task)) return false;
  if (task.automation?.batchId) return task.review.sourceKind !== "rehearsal" && task.handlingStatus !== "in_progress" && !b2TaskRisk(task);
  return task.review.sourceKind === "internal_feedback" && !task.draftVersion &&
    autoDraftApplies(autoDraftScope(db, owner, task.shopId), task.review);
}

/** 通过仅包含待调度任务的索引查找，用写事务复核全局和单店并发及过期租约。 */
export function claimB2Draft(): B2Claim | null {
  return withShopDb(/** 无待办时只读索引，避免占用写锁。 */ (db: DatabaseSync): B2Claim | null => {
    ensureB2Tables(db);
    const due = "json_extract(payload,'$.automation.nextAt')";
    const pending = due + " IS NOT NULL";
    if (!db.prepare(`SELECT 1 FROM b2_reply_tasks WHERE ${pending} AND ${due} <= ? LIMIT 1`).get(Date.now())) return null;
    return transaction(db, /** 领取和写入运行凭证不可分割。 */ (): B2Claim | null => {
      const now = Date.now();
      const active = `SELECT shop FROM b2_reply_tasks WHERE ${pending} AND ${due} > ? AND json_extract(payload,'$.run.id') IS NOT NULL`;
      const row = db.prepare(`WITH busy AS (${active})
        SELECT id,owner,payload FROM b2_reply_tasks
        WHERE ${pending} AND ${due} <= ? AND (SELECT COUNT(*) FROM busy) < ?
          AND shop NOT IN (SELECT shop FROM busy)
        ORDER BY ${due},rowid LIMIT 1`).get(now, now, maxConcurrent);
      if (!row) return null;
      const owner = String(row.owner);
      const id = String(row.id);
      const task = findB2Task(db, owner, id);
      if (!task) {
        // 错配快照内的编号和原评都不可信。只按本事务选中的行清理调度状态，不修补历史关联。
        const invalid = storedTask(String(row.payload));
        stopRun(invalid);
        touch(invalid);
        db.prepare("UPDATE b2_reply_tasks SET payload=?,updated=? WHERE id=? AND owner=?")
          .run(JSON.stringify(invalid), invalid.updatedAt, id, owner);
        syncBatchOutcome(db, { ...invalid, id }, false);
        return null;
      }
      const auto = task.automation;
      if (!auto) return null;
      if (task.run) {
        // 只有已到期而仍持有旧运行的记录计为失租，包括耗尽最后一次尝试的情况。
        console.warn("[B2] 后台租约到期", { runId: task.run.id, requestId: auto.batchId ?? id, attempt: auto.attempts });
      }
      if (!eligible(db, owner, task)) stopRun(task);
      else if (auto.attempts >= maxAttempts) {
        recordB2Failure(task, "起草中断，请重新起草。");
      } else {
        task.run = { id: randomUUID(), startedAt: new Date(now).toISOString() };
        task.runError = null;
        task.automation = { ...auto, attempts: auto.attempts + 1, nextAt: now + B2_RUN_LEASE_MS };
      }
      touch(task);
      saveTask(db, owner, task);
      return task.run ? { owner, task, runId: task.run.id, queueWaitMs: now - auto.nextAt } : null;
    });
  });
}

/** 只对尚持有当前自动租约的临时错误退避重试，不覆盖已停止、已审核或已编辑的内容。 */
export function releaseB2Draft(
  claim: B2Claim, message: string, transient: boolean, verifyWarning?: GenerationContext["verifyStore"],
): void {
  withShopDb(/** 短连接重新核对当前租约。 */ (db: DatabaseSync): void => transaction(db, /** 失败、退避和次数共用一次持久化。 */ (): void => {
    const task = activeB2Run(db, claim.owner, claim.task.id, claim.runId, claim.task);
    if (!task?.automation) return;
    const { attempts } = task.automation;
    if (transient && attempts < maxAttempts) {
      task.run = null;
      task.automation.nextAt = Date.now() + 5000 * 2 ** (attempts - 1);
    } else recordB2Failure(task, message, Boolean(verifyWarning?.(db)));
    touch(task);
    saveTask(db, claim.owner, task);
  }));
}
