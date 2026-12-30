/**
 * B2 在门店库中保存真实反馈的回复任务、商家决策和偏好。
 * 手工操作与自动起草共用同一反馈键和运行租约，数据库事务中不执行模型调用。
 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  B2_PAGE_SIZE, b2CanBatch, b2ComplaintSignal, b2CreateTaskSchema, b2RequestMessage, b2RequestSchema, b2ReviewedDraftSchema, b2ReviewSchema,
  b2SavePreferencesSchema, b2SendMessageSchema, b2Status, b2TaskPatchSchema, EMPTY_B2_FACTS, EMPTY_B2_PREFERENCES,
  type B2Filters, type B2ImportRow, type B2Message, type B2Preferences, type B2Request,
  type B2SendMessage, type B2StoreField, type B2Task, type B2Workspace,
} from "@/domain/b2/schema";
import type { ShopConfig } from "@/domain/shops";
import { activeBatchProgress, ensureBatchTable, syncBatchOutcome } from "./batch-progress";
import {
  replyMaterials, storeQuerySchema, type B2GenerationInput, type B2ReplyMaterials, type ExamplesQuery,
  type FeedbackQuery, type FeedbackResult, type ReplyExample, type StoreContext, type StoreQuery,
} from "./context";
import { b2DeliverySchema, type B2Delivery } from "./delivery";
import { ensureStoreReviewGuard, legacyRepliedDraft, relatedFeedback, replyExamples, replyStyle, storeFields, storeVersion } from "./materials";
import { autoDraftApplies, ensurePreferenceTable, writingPreferences } from "./preferences";
import {
  asReview, b2FeedbackFrom, saveImportedReviews, workspaceFilter, type B2ImportResult,
} from "./review-source";
import { transaction, withShopDb } from "@/server/shops/database";
import { ShopError } from "@/server/shops/http";
import { listOwnedShops, requireOwnedShop } from "@/server/shops/store";

/** 过期的人工运行可以重试，自动运行由调度器按尝试次数恢复。 */
export const B2_RUN_LEASE_MS = 120_000;
/** 商家输入、回复说明和错误共用原有的单任务消息上限。 */
const MAX_MESSAGES = 160;
const EXPIRED_MESSAGE = "上次生成未能完成，已保留草稿和补充内容，可以重试。";

/** 允许在 A1 已有数据库事务里初始化 B2，旧预演记录不迁移、不删除。 */
export function ensureB2Tables(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS b2_reply_tasks (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, shop TEXT NOT NULL REFERENCES shops(id),
    source_key TEXT, payload TEXT NOT NULL, updated TEXT NOT NULL,
    UNIQUE(owner,shop,source_key));
    CREATE INDEX IF NOT EXISTS b2_tasks_owner_shop ON b2_reply_tasks(owner,shop,updated DESC);
    CREATE INDEX IF NOT EXISTS b2_auto_due ON b2_reply_tasks(json_extract(payload,'$.automation.nextAt'))
      WHERE json_extract(payload,'$.automation.nextAt') IS NOT NULL;
    CREATE TABLE IF NOT EXISTS b2_platform_reviews (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, shop TEXT NOT NULL REFERENCES shops(id),
      source_key TEXT NOT NULL, payload TEXT NOT NULL, imported TEXT NOT NULL, UNIQUE(owner,shop,source_key));
    CREATE INDEX IF NOT EXISTS b2_platform_shop ON b2_platform_reviews(shop,imported DESC);`);
  ensurePreferenceTable(db);
  ensureBatchTable(db);
  ensureStoreReviewGuard(db);
}

/** 旧确认、复制及处理进度均不代替本次对回复稿的明确决策。 */
const B2_HISTORY = `(json_extract(t.payload,'$.manuallyRepliedAt') IS NOT NULL
  OR json_extract(t.payload,'$.decision') IS NOT NULL)`;

/** 导航角标和偏好外待审核数共用同一就绪条件。需人工核实的草稿也要计入。 */
export const B2_READY = `(t.id IS NOT NULL AND NOT ${B2_HISTORY}
  AND json_extract(t.payload,'$.run') IS NULL AND json_extract(t.payload,'$.automation') IS NULL
  AND COALESCE(json_extract(t.payload,'$.runError'),'')=''
  AND length(trim(json_extract(t.payload,'$.draft')))>0)`;

/** 打开门店库的短连接，所有 B2 接口共用建表逻辑。 */
export function withB2Db<T>(run: (db: DatabaseSync) => T): T {
  return withShopDb(/** 由门店库统一回收连接。 */ (db: DatabaseSync): T => {
    ensureB2Tables(db);
    return run(db);
  });
}

/** 起草错误可因重试、手改或跳过而清空，疑似投诉仍须在跟进中可见。 */
function rememberFailedComplaint(task: B2Task): void {
  if (task.runError && task.review?.text && b2ComplaintSignal(task.review.text)) task.failedComplaint = true;
}

/** 在持有写锁的事务中替换当前门店真实任务，拒绝错店或越权写入。 */
export function saveTask(db: DatabaseSync, owner: string, task: B2Task, generated = false): void {
  if (generated) delete task.failedComplaint;
  else rememberFailedComplaint(task);
  const result = db.prepare(`UPDATE b2_reply_tasks SET payload=?,updated=?
    WHERE id=? AND owner=? AND shop=? AND source_key=?`)
    .run(JSON.stringify(task), task.updatedAt, task.id, owner, task.shopId, "feedback:" + task.review.id);
  if (!result.changes) throw new ShopError(404, "找不到可处理的评价任务。");
  syncBatchOutcome(db, task, generated);
}

/** 补齐历史任务的快照。缺失、损坏或指向其他任务的请求不具备重试资格。 */
export function storedTask(payload: string): B2Task {
  const task = JSON.parse(payload) as B2Task;
  // 旧任务只有 runError，须在接管或取消清空错误之前补齐。
  rememberFailedComplaint(task);
  if (task.reviewedDraft != null && !b2ReviewedDraftSchema.safeParse(task.reviewedDraft).success) task.reviewedDraft = null;
  const request = task.request && b2RequestSchema.safeParse(task.request);
  if (!request?.success || ("messageId" in request.data && !b2RequestMessage(task)) ||
      ("shortcut" in request.data && !task.draft.trim())) task.request = null;
  return {
    ...task, decision: task.decision ?? null, automation: task.automation ?? null,
    copiedDraftVersion: task.copiedDraftVersion === undefined ? (task.copiedAt ? task.draftVersion : null) : task.copiedDraftVersion,
    repliedDraftVersion: task.repliedDraftVersion === undefined ? (task.manuallyRepliedAt ? task.draftVersion : null) : task.repliedDraftVersion,
    repliedDraft: task.repliedDraft === undefined && task.manuallyRepliedAt
      ? legacyRepliedDraft(task.draft, task.draftVersion, task.repliedDraftVersion) : task.repliedDraft ?? "",
  };
}

/** 按任务编号关联真实原评及归属。后台回收不能只凭旧快照或运行编号认领任务。 */
export function findB2Task(db: DatabaseSync, owner: string, id: string): B2Task | null {
  // 先用主键定位原评，再让两个来源分别按编号查找，避免每次轮询都遍历全部反馈。
  const row = db.prepare(`SELECT t.payload ${b2FeedbackFrom(db)} AND t.id=?
    AND f.visit=(SELECT json_extract(payload,'$.review.id') FROM b2_reply_tasks WHERE owner=? AND id=?)`)
    .get(owner, id, owner, id);
  return row ? storedTask(String(row.payload)) : null;
}

/** 商家按编号访问时，越权、原评错配和不存在使用同一个错误。 */
function taskRow(db: DatabaseSync, owner: string, id: string): B2Task {
  const task = findB2Task(db, owner, id);
  if (!task) throw new ShopError(404, "找不到可处理的评价任务。");
  return task;
}

/** 任务编辑版本与正文版本独立，每次业务变更只递增一次任务版本。 */
export function touch(task: B2Task): void {
  // 旧版本写入者会原样保留未知字段。只允许本次写入前仍匹配的审校依据随无关操作延续。
  if (task.reviewedDraft) {
    if (task.reviewedDraft.revision === task.revision) task.reviewedDraft.revision++;
    else task.reviewedDraft = null;
  }
  task.revision++;
  task.updatedAt = new Date().toISOString();
}

/** 清除仅服务于历史样例的旧版确认，不改动实际回复快照。 */
function revokeApproval(task: B2Task): void {
  task.approvedVersion = null;
  task.approvedAt = null;
}

/** 只有审校成功写回才能签发正文版本。修改依据时撤销版本，保留核实要求。 */
function updateReviewState(task: B2Task, delivery?: B2Delivery, fields: B2StoreField[] = [], warning = false): void {
  task.reviewedDraft = delivery ? { draftVersion: task.draftVersion, revision: task.revision, fields } : null;
  const needsHuman = delivery?.needsHuman || task.analysis?.needsHuman || task.questions?.length || warning;
  task.analysis = needsHuman ? {
    summary: "", topics: [], usedSources: [], missingFacts: [], suggestedActions: [], needsHuman: true,
  } : null;
  task.replyNote = delivery?.message ?? "";
  task.questions = [];
}

/** 人工编辑和主动停止均使排队、重试以及迟到的结果失效。 */
export function stopRun(task: B2Task): void {
  task.run = null;
  task.request = null;
  task.runError = null;
  task.automation = null;
}

/** 商家原话优先占用剩余空间，满额时仍在任务上单独保存最新说明或错误。 */
function appendAssistantMessage(task: B2Task, kind: B2Message["kind"], content: string | undefined): void {
  if (!content || task.messages.length >= MAX_MESSAGES) return;
  task.messages.push({ id: randomUUID(), role: "assistant", kind, content, createdAt: new Date().toISOString() });
}

/** 终止一次执行，仅为仍可重试的手动失败保留请求。调用方在原事务中递增版本并落库。 */
export function recordB2Failure(task: B2Task, message: string, warning = false): void {
  if (warning) updateReviewState(task, undefined, [], true);
  const request = task.automation ? null : task.request;
  stopRun(task);
  task.runError = message;
  appendAssistantMessage(task, "error", message);
  if (b2Status(task) === "failed" && task.messages.length < MAX_MESSAGES) task.request = request;
}

/** 手动运行从启动时间算起。损坏的时间不能让旧任务无限期占用编辑权。 */
function manualRunExpired(startedAt: string, now: number): boolean {
  const deadline = Date.parse(startedAt) + B2_RUN_LEASE_MS;
  return !Number.isFinite(deadline) || now >= deadline;
}

/** 普通读取只恢复手动运行。后台过期后仍须由队列重领或终止。 */
export function isExpiredManualRun(task: B2Task, now: number = Date.now()): boolean {
  return !!task.run && !task.automation && manualRunExpired(task.run.startedAt, now);
}

/** 领取和后续执行均须匹配当前未完成批次，禁止用旧批次的运行更新新批次。 */
export function matchesB2Batch(db: DatabaseSync, task: B2Task): boolean {
  const row = db.prepare("SELECT batch FROM b2_draft_batch_items WHERE task=? AND outcome IS NULL").get(task.id);
  return row?.batch === task.automation?.batchId;
}

/** 复核当前运行及调用方持有的原评和批次。只读检查不会续期，写入者在短事务内再次调用。 */
export function activeB2Run(
  db: DatabaseSync, owner: string, id: string, runId: string, expected?: B2Task,
): B2Task | null {
  const task = findB2Task(db, owner, id);
  if (!task?.run || task.run.id !== runId || !matchesB2Batch(db, task)) return null;
  if (expected && (task.shopId !== expected.shopId || task.review.id !== expected.review.id ||
      task.automation?.batchId !== expected.automation?.batchId || !isDeepStrictEqual(task.request, expected.request))) return null;
  // 已领取的后台任务按 nextAt 到期。手动执行必须持有完整请求，损坏时不能降级为普通起草。
  if (task.automation) {
    if (task.request || !Number.isFinite(task.automation.nextAt) || Date.now() >= task.automation.nextAt) return null;
  } else if (!task.request || isExpiredManualRun(task)) return null;
  return task;
}

/** 读取时恢复过期的手工运行，保留原请求与商家输入。 */
function recoverExpired(db: DatabaseSync, owner: string, task: B2Task): B2Task {
  if (isExpiredManualRun(task)) {
    recordB2Failure(task, EXPIRED_MESSAGE);
    touch(task);
    saveTask(db, owner, task);
  }
  return task;
}

/** 默认开关仅作用于新反馈。旧版偏好缺少该字段时沿用领域默认值。 */
function preferencesFromDb(db: DatabaseSync, owner: string, shopId: string): B2Preferences {
  const row = db.prepare("SELECT payload,version FROM b2_reply_preferences WHERE shop=? AND owner=?").get(shopId, owner);
  const defaults = { ...EMPTY_B2_PREFERENCES, examples: [] };
  return row ? { ...defaults, ...JSON.parse(String(row.payload)) as B2Preferences, version: Number(row.version) } : defaults;
}

/** 每次导入整批提交，任意分店或编号冲突都不会留下半批记录。 */
export function importB2Reviews(owner: string, shopId: string, rows: B2ImportRow[], expectedVersion?: number): B2ImportResult {
  return withB2Db(/** 领取当前门店连接。 */ (db: DatabaseSync): B2ImportResult =>
    transaction(db, /** 复核预览与分店归属后再写入整批。 */ (): B2ImportResult =>
      saveImportedReviews(db, owner, shopId, rows, expectedVersion)));
}

/** 同一门店的偏好按版本保存，防止另一窗口静默覆盖。 */
export function saveB2Preferences(owner: string, input: unknown): B2Preferences {
  const parsed = b2SavePreferencesSchema.parse(input);
  requireOwnedShop(owner, parsed.shopId);
  return withB2Db(/** 偏好变更和旧租约撤销共用同一门店库。 */ (db: DatabaseSync): B2Preferences =>
    transaction(db, /** 在写锁内校验设置版本。 */ (): B2Preferences => {
      const prior = preferencesFromDb(db, owner, parsed.shopId);
      if (prior.version !== parsed.version) throw new ShopError(409, "回复设置已更新，请重新载入后再保存。");
      const next: B2Preferences = {
        voice: parsed.voice, policy: parsed.policy ?? prior.policy, contact: parsed.contact ?? prior.contact,
        examples: parsed.examples, autoDraft: parsed.autoDraft ?? prior.autoDraft, version: prior.version,
        autoScores: parsed.autoScores?.toSorted(
          /** 星级顺序不影响自动起草范围。 */ (a: number, b: number): number => a - b,
        ) ?? prior.autoScores,
        autoComplaints: parsed.autoComplaints ?? prior.autoComplaints,
      };
      if (next.autoDraft && !next.autoScores?.length && !next.autoComplaints) {
        throw new ShopError(422, "请至少选择一项自动起草范围，或关闭自动起草。");
      }
      if (isDeepStrictEqual(prior, next)) return prior;
      next.version++;
      db.prepare(`INSERT INTO b2_reply_preferences(shop,owner,version,payload) VALUES(?,?,?,?)
        ON CONFLICT(shop) DO UPDATE SET owner=excluded.owner,version=excluded.version,payload=excluded.payload`)
        .run(parsed.shopId, owner, next.version, JSON.stringify(next));
      // 设置版本用于并发保存。只更新模型不可用的历史偏好时不改动任务。
      const scopeChanged = next.autoDraft !== prior.autoDraft || next.autoComplaints !== prior.autoComplaints
        || !isDeepStrictEqual(next.autoScores, prior.autoScores);
      const writingChanged = !isDeepStrictEqual(writingPreferences(prior), writingPreferences(next));
      if (!scopeChanged && !writingChanged) return next;
      const affected = db.prepare(`SELECT payload FROM b2_reply_tasks
        WHERE owner=? AND shop=? AND source_key IS NOT NULL AND json_extract(payload,'$.mode')='feedback'
        AND ((? AND json_extract(payload,'$.automation') IS NOT NULL AND json_extract(payload,'$.automation.batchId') IS NULL)
        OR (? AND (
          json_extract(payload,'$.run') IS NOT NULL OR json_extract(payload,'$.approvedVersion') IS NOT NULL
          OR json_extract(payload,'$.reviewedDraft') IS NOT NULL
          OR json_extract(payload,'$.analysis') IS NOT NULL OR json_extract(payload,'$.replyNote') <> ''
          OR json_array_length(payload,'$.questions') > 0)))`)
        .all(owner, parsed.shopId, Number(scopeChanged), Number(writingChanged));
      for (const row of affected) {
        const task = storedTask(String(row.payload));
        const excluded = scopeChanged && !!task.automation && !task.automation.batchId && !autoDraftApplies(next, task.review);
        // 待领取的任务会读取最新偏好。自动范围只撤销不再符合条件的自动任务。
        if (!excluded && (!writingChanged || (task.automation && !task.run))) continue;
        if (task.run) {
          stopRun(task);
          task.runError = "门店回复设置已更新，请按新设置重新生成。";
        } else if (excluded) stopRun(task);
        if (writingChanged) {
          updateReviewState(task);
          revokeApproval(task);
        }
        touch(task);
        saveTask(db, owner, task);
      }
      return next;
    }));
}

/** 按审核优先级排序时只提取必要字段，不把全店任务的消息历史传回应用。相同优先级沿用原有的稳定顺序。 */
function pendingOrder(db: DatabaseSync, now: number, risk: string): string {
  db.function("b2_expired", { deterministic: true },
    /** 人工改写与列表查询使用同一个截止时刻，后台到期留给队列重领。 */
    (started: unknown): number => Number(manualRunExpired(String(started), now)));
  return `CASE
    WHEN ${risk} THEN 0
    WHEN ${B2_READY} THEN 1
    WHEN json_extract(t.payload,'$.automation') IS NOT NULL THEN 3
    WHEN json_extract(t.payload,'$.run') IS NOT NULL THEN CASE WHEN b2_expired(json_extract(t.payload,'$.run.startedAt')) THEN 2 ELSE 3 END
    WHEN COALESCE(json_extract(t.payload,'$.runError'),'')<>'' THEN 2
    ELSE 4 END, `;
}

/** 跟随偏好仅筛选显示范围，不补建任务。复用入队判断以包含高星投诉。 */
function workspaceScope(
  db: DatabaseSync, scope: B2Filters["scope"], preferences: B2Preferences,
): { pending: string; outside: string } {
  if (!scope || preferences.autoDraft === false) {
    return { pending: scope === "outside" ? "0" : `NOT ${B2_HISTORY}`, outside: "0" };
  }
  db.function("b2_auto", { deterministic: true },
    /** 只投影本条原评的评分和正文，平台无评分仍独立于起草星级。 */
    (score, text): number => Number(autoDraftApplies(preferences, {
      score: score === null ? null : Number(score), text: String(text),
    })),
  );
  const included = "b2_auto(json_extract(f.payload,'$.score'), json_extract(f.payload,'$.text'))";
  const outside = `NOT ${included} AND ${B2_READY}`;
  return { pending: scope === "outside" ? outside : `NOT ${B2_HISTORY} AND ${included}`, outside };
}

/** 先按当前门店、范围、任务状态筛选排序再分页。历史记录始终独立于自动起草偏好。 */
export function getB2Workspace(
  owner: string, shopId?: string | null, page = 1, tab: "pending" | "history" | "follow" = "pending", filters: B2Filters = {},
): B2Workspace {
  const shops = listOwnedShops(owner).map(/** 仅返回切换门店需要的字段。 */ ({ merchant }: ShopConfig) =>
    ({ id: merchant.id, name: merchant.name, categoryLabel: merchant.categoryLabel }));
  const currentShop = shopId ? shops.find(/** 指定门店不可静默回退。 */ (shop): boolean => shop.id === shopId) : shops[0];
  if (shopId && !currentShop) throw new ShopError(404, "找不到可管理的门店。");
  const workspace: B2Workspace = {
    shops, currentShop: currentShop ?? null, feedbacks: [], tasks: [], preferences: { ...EMPTY_B2_PREFERENCES, examples: [] },
    page: 1, total: 0, pendingCount: 0, historyCount: 0, followCount: 0,
  };
  if (!currentShop) return workspace;
  const { id } = currentShop;
  return withB2Db(/** 关联当前页的门店设置与回复任务。 */ (db: DatabaseSync): B2Workspace =>
    transaction(db, /** 计数、分页和过期运行恢复使用同一快照。 */ (): B2Workspace => {
      workspace.preferences = preferencesFromDb(db, owner, id);
      workspace.effectiveScores = workspace.preferences.autoDraft === false ? null :
        workspace.preferences.autoScores ?? EMPTY_B2_PREFERENCES.autoScores!;
      workspace.activeBatches = activeBatchProgress(db, owner, id);
      const { clause, values, risk } = workspaceFilter(db, filters);
      const now = Date.now();
      const base = b2FeedbackFrom(db) + " AND f.shop=?";
      const source = base + clause;
      const { pending, outside } = workspaceScope(db, tab === "pending" ? filters.scope : undefined, workspace.preferences);
      db.function("b2_status", { deterministic: true },
        /** 超时的手动任务计入失败，实际恢复仍在读取本页任务时进行。 */
        (payload): string => {
          const task = payload ? storedTask(String(payload)) : undefined;
          return task && isExpiredManualRun(task, now) ? "failed" : b2Status(task);
        },
      );
      // 跟进按原评去重，跨待处理与历史。主动备注或已命中核实的原评在采用后仍然可见。
      const handling = "COALESCE(json_extract(t.payload,'$.handlingStatus'),'pending')";
      const follow = `(${handling}<>'resolved' AND (${handling}='in_progress' OR ${risk}
        OR json_extract(t.payload,'$.failedComplaint')=1
        OR (t.id IS NOT NULL AND b2_complaint(json_extract(f.payload,'$.text'))
          AND (COALESCE(json_extract(t.payload,'$.runError'),'')<>'' OR b2_status(t.payload)='failed'))))`;
      const counts = db.prepare(`SELECT COUNT(*) FILTER (WHERE NOT ${B2_HISTORY}) AS pending,
        COUNT(*) FILTER (WHERE ${follow}) AS follow, COUNT(*) FILTER (WHERE ${B2_HISTORY}) AS history ${base}`)
        .get(owner, id);
      workspace.historyCount = Number(counts?.history ?? 0);
      workspace.pendingCount = Number(counts?.pending ?? 0);
      workspace.followCount = Number(counts?.follow ?? 0);
      workspace.outsideReadyCount = outside === "0" || (filters.status && filters.status !== "ready") ? 0 :
        Number(db.prepare(`SELECT COUNT(*) AS n ${source} AND ${outside}`).get(owner, id, ...values)?.n);
      let filter = tab === "history" ? B2_HISTORY : tab === "follow" ? follow : pending;
      if (filters.status === "busy") filter += " AND b2_status(t.payload) IN ('queued','running')";
      else if (filters.status) {
        filter += " AND b2_status(t.payload)=?";
        values.push(filters.status);
      }
      workspace.total = clause || filters.status || filters.scope ?
        Number(db.prepare(`SELECT COUNT(*) AS n ${source} AND ${filter}`).get(owner, id, ...values)?.n) :
        tab === "history" ? workspace.historyCount : tab === "follow" ? workspace.followCount : workspace.pendingCount;
      workspace.page = Math.max(1, Math.min(page, Math.ceil(workspace.total / B2_PAGE_SIZE)));
      const order = tab === "pending" ? pendingOrder(db, now, risk) : "";
      const rows = db.prepare(`SELECT f.visit,f.payload,f.kind,f.importedAt,t.payload AS task ${source} AND ${filter}
        ORDER BY ${order}CASE WHEN length(f.received)=10 THEN julianday(f.received, '-8 hours') ELSE julianday(f.received) END DESC,
          f.ordinal DESC, f.visit DESC LIMIT ? OFFSET ?`)
        .all(owner, id, ...values, B2_PAGE_SIZE, (workspace.page - 1) * B2_PAGE_SIZE);
      for (const row of rows) {
        workspace.feedbacks.push(asReview(id, String(row.visit), String(row.payload), String(row.kind), row.importedAt));
        if (row.task) workspace.tasks.push(recoverExpired(db, owner, storedTask(String(row.task))));
      }
      return workspace;
    }));
}

/** 已有写事务中按访问号创建或复用本店反馈任务，避免人工与自动起草各建一份。 */
export function findOrCreateB2Task(db: DatabaseSync, owner: string, shopId: string, feedbackId: string, expectNew = false): B2Task {
  const row = db.prepare(`SELECT f.payload,f.kind,f.importedAt,t.payload AS task ${b2FeedbackFrom(db)}
    AND f.shop=? AND f.visit=?`).get(owner, shopId, feedbackId);
  if (!row) {
    const conflict = db.prepare("SELECT 1 FROM b2_reply_tasks WHERE owner=? AND shop=? AND source_key=?")
      .get(owner, shopId, "feedback:" + feedbackId);
    if (conflict) throw new ShopError(409, "回复任务与原反馈不匹配，请核对门店记录。");
    throw new ShopError(404, "找不到本店可处理的内部反馈或平台评价。");
  }
  if (row.task && expectNew) throw new ShopError(409, "评价已开始处理，请刷新后重新选择。");
  if (row.task) return recoverExpired(db, owner, storedTask(String(row.task)));
  const review = asReview(shopId, feedbackId, String(row.payload), String(row.kind), row.importedAt);
  const now = new Date().toISOString();
  const task: B2Task = {
    id: randomUUID(), shopId, mode: "feedback", title: review.text.replace(/\s+/gu, " ").slice(0, 36),
    review, facts: { ...EMPTY_B2_FACTS }, decision: null, automation: null,
    draft: "", draftVersion: 0, reviewedDraft: null, approvedVersion: null, approvedAt: null, copiedAt: null, manuallyRepliedAt: null,
    copiedDraftVersion: null, repliedDraftVersion: null, repliedDraft: "",
    handlingStatus: "pending", handlingNote: "", replyNote: "", analysis: null, questions: [], messages: [],
    revision: 1, request: null, run: null, runError: null, createdAt: now, updatedAt: now,
  };
  const result = db.prepare(`INSERT INTO b2_reply_tasks(id,owner,shop,source_key,payload,updated) VALUES(?,?,?,?,?,?)
    ON CONFLICT(owner,shop,source_key) DO NOTHING`)
    .run(task.id, owner, shopId, "feedback:" + feedbackId, JSON.stringify(task), now);
  // 写锁内已排除合法旧任务。冲突表示旧数据与反馈不匹配，不覆盖或回传该快照。
  if (!result.changes) throw new ShopError(409, "回复任务与原反馈不匹配，请核对门店记录。");
  return task;
}

/** 只有真实反馈标识可以新建任务，正文、评分由服务端读取。 */
export function createB2Task(owner: string, input: unknown): B2Task {
  const parsed = b2CreateTaskSchema.parse(input);
  return withB2Db(/** 使用门店短连接。 */ (db: DatabaseSync): B2Task =>
    transaction(db, /** 按反馈键去重。 */ (): B2Task => findOrCreateB2Task(db, owner, parsed.shopId, parsed.feedbackId)));
}

/** 加载当前经营者的任务，必要时恢复过期的手工运行。 */
export function getB2Task(owner: string, id: string): B2Task {
  return withB2Db(/** 使用门店短连接。 */ (db: DatabaseSync): B2Task =>
    transaction(db, /** 原子读取并恢复。 */ (): B2Task => recoverExpired(db, owner, taskRow(db, owner, id))));
}

/** 单条审核和批量审核都使用商家核对过的两个版本。发现越权或过期时，整批回滚。 */
export function reviewB2Tasks(owner: string, input: unknown): B2Task[] {
  const { shopId, action, scope, items } = b2ReviewSchema.parse(input);
  return withB2Db(/** 所有选中任务必须属于同一个经营者和门店。 */ (db: DatabaseSync): B2Task[] =>
    transaction(db, /** 按请求顺序提交同一时刻的决策快照。 */ (): B2Task[] => {
      const at = new Date().toISOString();
      const tasks: B2Task[] = [];
      for (const item of items) {
        const task = recoverExpired(db, owner, taskRow(db, owner, item.id));
        if (task.shopId !== shopId) throw new ShopError(404, "找不到本店可处理的评价任务。");
        if (task.revision !== item.revision || task.draftVersion !== item.draftVersion) {
          throw new ShopError(409, "回复内容或状态已有更新，请刷新后重新核对。");
        }
        if (task.manuallyRepliedAt) throw new ShopError(409, "已登记实际回复，不能更改审核决定。");
        if (task.run && !(task.automation && action === "skip")) {
          throw new ShopError(409, "回复仍在生成，请稍后操作或先停止本次生成。");
        }
        if (action === "reopen") {
          if (!task.decision) throw new ShopError(409, "当前任务没有可以撤销的决定。");
          task.decision = null;
        } else {
          if (task.decision) throw new ShopError(409, "此反馈已有决定，请先移回待处理。");
          if (scope === "batch" && !b2CanBatch(task)) throw new ShopError(409, "存在需单独核实、未审校或尚未就绪的回复，请重新选择。");
          if (action === "adopt" && !task.draft.trim()) throw new ShopError(409, "请先准备完整的回复正文。");
          task.decision = { kind: action, at, draftVersion: task.draftVersion, draft: task.draft };
        }
        if (task.automation || task.request) stopRun(task);
        touch(task);
        saveTask(db, owner, task);
        tasks.push(task);
      }
      return tasks;
    }));
}

/** 业务编辑只替换明确指定的字段，不允许客户端直接写决策或模型运行状态。 */
export function patchB2Task(owner: string, id: string, input: unknown): B2Task {
  const patch = b2TaskPatchSchema.parse(input);
  return withB2Db(/** 取当前任务并核对原始版本。 */ (db: DatabaseSync): B2Task =>
    transaction(db, /** 实际回复、复制和处理进展各自独立。 */ (): B2Task => {
      const task = recoverExpired(db, owner, taskRow(db, owner, id));
      if (patch.action === "mark_replied" && task.manuallyRepliedAt) {
        // 回执丢失时允许同稿同内容回读。已登记的实发正文不可因重试或后来手改而改变。
        if (patch.draftVersion === task.draftVersion && task.repliedDraft && task.repliedDraft === (patch.repliedDraft ?? task.draft)) {
          return task;
        }
        throw new ShopError(409, "此评价已有实际回复，请刷新后核对。");
      }
      // 复制只登记浏览器已完成的事件，按正文版本核对，不与生成启动争抢编辑版本。
      if (patch.action !== "copied" && patch.revision !== task.revision) throw new ShopError(409, "任务已有更新，请重新载入后再操作。");
      if (task.run && !["save_draft", "save_facts", "cancel_run", "copied"].includes(patch.action)) {
        throw new ShopError(409, "回复仍在生成，请稍后操作或先停止本次生成。");
      }
      switch (patch.action) {
        case "save_draft":
          if (task.draft === patch.draft) return task;
          stopRun(task);
          task.draft = patch.draft;
          task.reviewedDraft = null;
          task.replyNote = "";
          task.draftVersion++;
          if (!task.manuallyRepliedAt) task.decision = null;
          revokeApproval(task);
          break;
        case "save_facts": {
          const { verifiedFacts, completedActions, authorizedActions = task.facts.authorizedActions } = patch.facts;
          if (verifiedFacts !== task.facts.verifiedFacts || completedActions !== task.facts.completedActions) {
            stopRun(task);
            updateReviewState(task);
            if (!task.manuallyRepliedAt) task.decision = null;
            revokeApproval(task);
          } else if (authorizedActions === task.facts.authorizedActions) return task;
          task.facts = { verifiedFacts, completedActions, authorizedActions };
          break;
        }
        case "copied":
          if (!task.draft || patch.draftVersion !== task.draftVersion) {
            throw new ShopError(409, "回复版本已更新，请使用当前草稿再操作。");
          }
          task.copiedAt = new Date().toISOString();
          task.copiedDraftVersion = task.draftVersion;
          break;
        case "mark_replied": {
          const actual = patch.repliedDraft ?? task.draft;
          if (task.decision?.kind === "skip") throw new ShopError(409, "请先撤销无需回复，再登记实际回复。");
          if (!actual || patch.draftVersion !== task.draftVersion) {
            throw new ShopError(409, "回复版本已更新，请核对实际发出的内容。");
          }
          stopRun(task);
          task.manuallyRepliedAt = new Date().toISOString();
          task.repliedDraftVersion = actual === task.draft && task.draftVersion > 0 ? task.draftVersion : null;
          task.repliedDraft = actual;
          break;
        }
        case "set_handling":
          if (patch.handlingStatus === "resolved" && !patch.handlingNote.trim()) {
            throw new ShopError(422, "请补充实际处理结果，再登记为已解决。");
          }
          if (task.handlingStatus === patch.handlingStatus && task.handlingNote === patch.handlingNote) return task;
          if (task.request) stopRun(task);
          task.reviewedDraft = null;
          task.replyNote = "";
          task.handlingStatus = patch.handlingStatus;
          task.handlingNote = patch.handlingNote;
          break;
        case "cancel_run":
          stopRun(task);
          break;
      }
      if (patch.action === "copied") task.updatedAt = new Date().toISOString();
      else touch(task);
      saveTask(db, owner, task);
      return task;
    }));
}

/** 重试只能复用本任务当前失败的请求。新要求签发独立编号，仅显式输入追加商家原话。 */
function requestForRun(task: B2Task, command: B2SendMessage, createdAt: string): B2Request {
  const { action } = command;
  if (action === "retry") {
    if (b2Status(task) !== "failed" || task.request?.id !== command.requestId) {
      throw new ShopError(409, "本次请求已失效，请刷新后重新起草或补充要求。");
    }
    return task.request;
  }
  const id = randomUUID();
  if (action === "draft") return { id, action };
  if ("shortcut" in command) {
    if (!task.draft.trim()) throw new ShopError(409, "请先起草回复，再使用快捷改写。");
    return { id, action, shortcut: command.shortcut };
  }
  const messageId = randomUUID();
  task.messages.push({
    id: messageId, source: "merchant", role: "user", kind: "message", content: command.message, createdAt,
  });
  return { id, action, messageId };
}

/** 在同一事务接管自动起草、落库逻辑请求，为本次尝试签发新的手动运行租约。 */
export function beginB2Run(owner: string, id: string, input: unknown): B2Task {
  const parsed = b2SendMessageSchema.parse(input);
  return withB2Db(/** 调用者在事务结束后执行模型。 */ (db: DatabaseSync): B2Task =>
    transaction(db, /** 仅最新任务版本可启动新一轮改写。 */ (): B2Task => {
      const task = recoverExpired(db, owner, taskRow(db, owner, id));
      if (parsed.revision !== task.revision) throw new ShopError(409, "任务已有更新，请重新载入后再发送。");
      if (task.run && !task.automation) throw new ShopError(409, "正在生成这条回复，请等待完成或先停止。");
      if (task.messages.length >= MAX_MESSAGES) throw new ShopError(422, "当前任务的讨论已较长，请保存需要的内容后继续人工编辑。");
      const now = new Date().toISOString();
      task.request = requestForRun(task, parsed, now);
      // 新要求可能补充争议事实。停止或失败后保留旧稿，不能恢复旧依据。
      task.reviewedDraft = null;
      task.automation = null;
      task.run = { id: randomUUID(), startedAt: now };
      task.runError = null;
      task.replyNote = "";
      revokeApproval(task);
      touch(task);
      saveTask(db, owner, task);
      return task;
    }));
}

/** 生成器只接收写作输入。门店依据在最终提交事务中单独复核。 */
export type GenerationContext = B2GenerationInput & {
  /** 返回已复核的配置组，未查配置时返回空数组，失效时返回 null。 */
  verifyStore(db: DatabaseSync): B2StoreField[] | null;
};

/** 复验审校交付、执行租约及所用资料，正文和批次结果在同一事务内写入。 */
export function finishB2Run(
  owner: string, id: string, runId: string, output: B2Delivery, verifyStore?: GenerationContext["verifyStore"],
): B2Task {
  const result = b2DeliverySchema.parse(output);
  return withB2Db(/** 自动和人工生成共用完成入口。 */ (db: DatabaseSync): B2Task =>
    transaction(db, /** 写入审校后的新稿，清除旧稿的决策。 */ (): B2Task => {
      const task = activeB2Run(db, owner, id, runId);
      if (!task) throw new ShopError(409, "这次生成已停止或任务已有新编辑，未覆盖当前内容。");
      const fields = verifyStore ? verifyStore(db) : [];
      if (!fields) throw new ShopError(409, "本轮使用的门店资料已有更新，未覆盖当前内容。");
      if (result.draft !== task.draft) {
        task.draft = result.draft;
        task.draftVersion++;
      }
      updateReviewState(task, result, fields);
      appendAssistantMessage(task, "message", result.message);
      stopRun(task);
      if (!task.manuallyRepliedAt) task.decision = null;
      revokeApproval(task);
      touch(task);
      saveTask(db, owner, task, true);
      return task;
    }));
}

/** 手动执行失败时登记可读错误，取消时传入空值并撤销重试资格。已有稿件、决定和输入均保留。 */
export function failB2Run(
  owner: string, id: string, runId: string, message: string | null, verifyWarning?: GenerationContext["verifyStore"],
): B2Task {
  return withB2Db(/** 只处理当前请求持有的运行。 */ (db: DatabaseSync): B2Task =>
    transaction(db, /** 迟到失败不得中断后来的生成。 */ (): B2Task => {
      const task = taskRow(db, owner, id);
      if (task.automation || task.run?.id !== runId || !matchesB2Batch(db, task)) return task;
      if (isExpiredManualRun(task)) return recoverExpired(db, owner, task);
      if (message === null) stopRun(task);
      else recordB2Failure(task, message, Boolean(verifyWarning && activeB2Run(db, owner, id, runId) && verifyWarning(db)));
      touch(task);
      saveTask(db, owner, task);
      return task;
    }));
}

/** 仅预取当前原评和语气。每项补充资料都按同一手动请求或队列租约重新校验后读取。 */
export function getB2GenerationContext(owner: string, task: B2Task): GenerationContext {
  const { id, shopId } = task;
  if (!task.run) throw new ShopError(409, "请先启动本次回复生成。");
  const runId = task.run.id;
  const used: { query: StoreQuery; result: StoreContext }[] = [];
  // 旧确认稿能够撤销，实际回复为独立快照。仅跟踪确实返回给模型的旧确认版本。
  const approvals = new Map<string, number>();
  let checkedVersion: number | undefined;

  /** 配置版本变化时仅重查使用过的字段和筛选结果。未使用的点位、照片等变更不撤权。 */
  function verifyStore(db: DatabaseSync): B2StoreField[] | null {
    for (const [sampleId, version] of approvals) {
      const sample = findB2Task(db, owner, sampleId);
      if (!sample || sample.shopId !== shopId || sample.approvedVersion !== version || sample.draftVersion !== version) return null;
    }
    if (checkedVersion === undefined) return [];
    const version = storeVersion(db, owner, shopId);
    if (version !== checkedVersion) {
      for (const { query, result } of used) {
        if (!isDeepStrictEqual(storeFields(db, owner, shopId, query), result)) return null;
      }
      checkedVersion = version;
    }
    return [...new Set(used.flatMap(
      /** 只保留实际返回过的配置组，筛选词和回执随本轮结束释放。 */
      ({ query }: (typeof used)[number]): B2StoreField[] => query.fields,
    ))];
  }

  /** 只读事务使归属、原评、租约和所查资料处于同一快照，事务外才执行模型调用。 */
  function read<T>(select: (db: DatabaseSync, current: B2Task) => T): T {
    return withShopDb(/** 每次读取单独开连接，不能沿用上次的授权。 */ (db: DatabaseSync): T => {
      db.exec("BEGIN");
      try {
        const current = activeB2Run(db, owner, id, runId, task);
        if (!current || !verifyStore(db)) throw new ShopError(409, "回复任务或资料已有更新，请重新核对。");
        return select(db, current);
      } finally {
        db.exec("ROLLBACK");
      }
    });
  }

  const materials = read(/** 以库内的原评和请求为准，不信任调用方的任务副本。 */ (db: DatabaseSync, current: B2Task): B2ReplyMaterials =>
    replyMaterials(current, replyStyle(db, owner, shopId)));
  const context: GenerationContext = {
    materials, runId, verifyStore,
    /** 模型出站和等待期间复核权限。数据库故障交给运行边界处理。 */
    isActive(): boolean {
      try {
        return read(/** 此次只检查运行资格。 */ (): boolean => true);
      } catch (error) {
        if (error instanceof ShopError) return false;
        throw error;
      }
    },
    /** 工具目录之外仍校验完整参数。任一未授权字段使整次读取失败。 */
    readStore(input: unknown): StoreContext {
      return read(/** 只记录本次查询实际返回的资料。 */ (db: DatabaseSync): StoreContext => {
        const parsed = storeQuerySchema.safeParse(input);
        if (!parsed.success) throw new ShopError(403, "本轮无法查询指定的门店资料。");
        const query = parsed.data;
        checkedVersion ??= storeVersion(db, owner, shopId);
        const result = storeFields(db, owner, shopId, query);
        used.push({ query, result: structuredClone(result) });
        return result;
      });
    },
    /** 口吻样例使用本次原评的来源和平台，不能由工具参数指定。 */
    readExamples(query: ExamplesQuery): ReplyExample[] {
      return read(/** 从已授权门店取有限样例。 */ (db: DatabaseSync, current: B2Task): ReplyExample[] =>
        replyExamples(db, owner, current, query,
          /** 仅在服务端保留样例的身份与版本。 */
          (sampleId: string, version: number): void => { approvals.set(sampleId, version); },
        ));
    },
  };
  if (materials.review.sourceKind === "internal_feedback" && materials.merchantConversation.currentInput) {
    /** 仅针对本轮主动补充的店内反馈开放其他顾客的有限片段。 */
    context.findRelatedFeedback = (query: FeedbackQuery): FeedbackResult => read(
      /** 当前原评必须排除在检索结果外。 */ (db: DatabaseSync, current: B2Task): FeedbackResult =>
        relatedFeedback(db, current, query),
    );
  }
  return context;
}
