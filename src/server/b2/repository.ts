/**
 * B2 在门店库中保存真实反馈的回复任务、商家决策和偏好。
 * 手工操作与自动起草共用同一反馈键和运行租约，数据库事务中不执行模型调用。
 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  B2_PAGE_SIZE, b2CanBatch, b2CreateTaskSchema, b2GenerationResultSchema, b2ReviewSchema,
  b2SavePreferencesSchema, b2SendMessageSchema, b2TaskPatchSchema, EMPTY_B2_FACTS, EMPTY_B2_PREFERENCES,
  type B2GenerationResult, type B2Preferences, type B2Review, type B2Task, type B2Workspace,
} from "@/domain/b2/schema";
import type { ShopConfig } from "@/domain/shops";
import type { StoreFeedback } from "@/server/shops/activity";
import { transaction, withShopDb } from "@/server/shops/database";
import { ShopError } from "@/server/shops/http";
import { listOwnedShops, requireOwnedShop } from "@/server/shops/store";
import type { B2GenerationInput } from "./generate";

/** 过期的人工运行可以重试，自动运行由调度器按尝试次数恢复。 */
export const B2_RUN_LEASE_MS = 120_000;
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
    CREATE TABLE IF NOT EXISTS b2_reply_preferences (
    shop TEXT PRIMARY KEY REFERENCES shops(id), owner TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL);`);
}

/** 操作尚未产生访问记录的新门店时，允许反馈表还未建立。 */
export function hasB2FeedbackTable(db: DatabaseSync): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='store_feedback'").get();
}

/** 反馈队列和经营概览共用授权来源，首个参数必须为当前经营者。 */
export const B2_FEEDBACK_FROM = `FROM store_feedback f JOIN shops s ON s.id=f.shop
  LEFT JOIN b2_reply_tasks t ON t.owner=s.owner AND t.shop=f.shop AND t.source_key='feedback:'||f.visit
    AND json_extract(t.payload,'$.mode')='feedback'
    AND json_extract(t.payload,'$.shopId')=f.shop AND json_extract(t.payload,'$.review.shopId')=f.shop
    AND json_extract(t.payload,'$.review.id')=f.visit AND json_extract(t.payload,'$.review.sourceKind')='internal_feedback'
    AND json_extract(t.payload,'$.review.score') IN (1,2)
  WHERE s.owner=? AND json_extract(f.payload,'$.score') IN (1,2)`;

/** 旧确认、复制及处理进度均不代替本次对回复稿的明确决策。 */
export const B2_HISTORY = `(json_extract(t.payload,'$.manuallyRepliedAt') IS NOT NULL
  OR json_extract(t.payload,'$.decision') IS NOT NULL)`;

/** 打开门店库的短连接，所有 B2 接口共用建表逻辑。 */
function withB2Db<T>(run: (db: DatabaseSync) => T): T {
  return withShopDb(/** 由门店库统一回收连接。 */ (db: DatabaseSync): T => {
    ensureB2Tables(db);
    return run(db);
  });
}

/** 在持有写锁的事务中替换当前门店真实任务，拒绝错店或越权写入。 */
export function saveTask(db: DatabaseSync, owner: string, task: B2Task): void {
  const result = db.prepare(`UPDATE b2_reply_tasks SET payload=?,updated=?
    WHERE id=? AND owner=? AND shop=? AND source_key=?`)
    .run(JSON.stringify(task), task.updatedAt, task.id, owner, task.shopId, "feedback:" + task.review.id);
  if (!result.changes) throw new ShopError(404, "找不到可处理的评价任务。");
}

/** 旧版人工回复仅在正文未改时保留时间，可补全当时快照；旧版文案确认不推断为采纳。 */
export function storedTask(payload: string): B2Task {
  const task = JSON.parse(payload) as B2Task;
  return {
    ...task, decision: task.decision ?? null, automation: task.automation ?? null,
    copiedDraftVersion: task.copiedDraftVersion === undefined ? (task.copiedAt ? task.draftVersion : null) : task.copiedDraftVersion,
    repliedDraftVersion: task.repliedDraftVersion === undefined ? (task.manuallyRepliedAt ? task.draftVersion : null) : task.repliedDraftVersion,
    repliedDraft: task.repliedDraft === undefined ? (task.manuallyRepliedAt ? task.draft : "") : task.repliedDraft,
  };
}

/** 每个按 ID 的操作都复核门店归属和来源，历史预演即使持有直接链接也不可读取。 */
function taskRow(db: DatabaseSync, owner: string, id: string): B2Task {
  const row = hasB2FeedbackTable(db) && db.prepare(`SELECT t.payload ${B2_FEEDBACK_FROM} AND t.id=?`).get(owner, id);
  if (!row) throw new ShopError(404, "找不到可处理的评价任务。");
  return storedTask(String(row.payload));
}

/** 任务编辑版本与正文版本独立，每次业务变更只递增一次任务版本。 */
export function touch(task: B2Task): void {
  task.revision++;
  task.updatedAt = new Date().toISOString();
}

/** 清除仅服务于历史样例的旧版确认，不改动实际回复快照。 */
function revokeApproval(task: B2Task): void {
  task.approvedVersion = null;
  task.approvedAt = null;
}

/** 清理过期说明和分析，不因改动语气或补充事实绕过旧稿的人工核实要求。 */
function clearAnalysis(task: B2Task): void {
  task.analysis = task.analysis?.needsHuman || task.questions.length ? {
    summary: "", topics: [], usedSources: [], missingFacts: [], suggestedActions: [], needsHuman: true,
  } : null;
  task.replyNote = "";
  task.questions = [];
}

/** 人工编辑和主动停止均使排队、重试以及迟到的结果失效。 */
function stopRun(task: B2Task): void {
  task.run = null;
  task.runError = null;
  task.automation = null;
}

/** 自动任务过期由后台任务负责恢复，普通读取不能消费其重试次数。 */
export function isExpiredB2Run(task: B2Task): boolean {
  return !!task.run && !task.automation && Date.now() - Date.parse(task.run.startedAt) >= B2_RUN_LEASE_MS;
}

/** 读取时恢复过期的手工运行；保留商家输入，不伪造模型正文。 */
function recoverExpired(db: DatabaseSync, owner: string, task: B2Task): B2Task {
  if (isExpiredB2Run(task)) {
    task.run = null;
    task.runError = EXPIRED_MESSAGE;
    task.messages.push({ id: randomUUID(), role: "assistant", kind: "error", content: EXPIRED_MESSAGE, createdAt: new Date().toISOString() });
    touch(task);
    saveTask(db, owner, task);
  }
  return task;
}

/** 默认开关仅作用于新反馈。旧版偏好缺少该字段时沿用领域默认值。 */
export function preferencesFromDb(db: DatabaseSync, owner: string, shopId: string): B2Preferences {
  const row = db.prepare("SELECT payload,version FROM b2_reply_preferences WHERE shop=? AND owner=?").get(shopId, owner);
  const defaults = { ...EMPTY_B2_PREFERENCES, examples: [] };
  return row ? { ...defaults, ...JSON.parse(String(row.payload)) as B2Preferences, version: Number(row.version) } : defaults;
}

/** 反馈编号和门店来自数据表，旧版快照中没有编号也能按访问记录准确关联。 */
function asReview(shopId: string, visit: string, payload: string): B2Review {
  const feedback = JSON.parse(payload) as StoreFeedback;
  return {
    id: visit, shopId, shopName: feedback.shopName,
    sourceKind: "internal_feedback", sourceLabel: "店内内部反馈", text: feedback.text,
    score: feedback.score, submitted: feedback.submitted, pointLabel: feedback.pointLabel, itemName: feedback.itemName,
  };
}

/** 单独查询偏好也必须先验证经营范围。 */
export function getB2Preferences(owner: string, shopId: string): B2Preferences {
  requireOwnedShop(owner, shopId);
  return withB2Db(/** 读取已授权门店设置。 */ (db: DatabaseSync): B2Preferences => preferencesFromDb(db, owner, shopId));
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
        examples: parsed.examples, autoDraft: parsed.autoDraft ?? prior.autoDraft, version: prior.version + 1,
      };
      const writingChanged = prior.voice !== next.voice || prior.policy !== next.policy || prior.contact !== next.contact
        || JSON.stringify(prior.examples) !== JSON.stringify(next.examples);
      if (!writingChanged && next.autoDraft === prior.autoDraft) return prior;
      db.prepare(`INSERT INTO b2_reply_preferences(shop,owner,version,payload) VALUES(?,?,?,?)
        ON CONFLICT(shop) DO UPDATE SET owner=excluded.owner,version=excluded.version,payload=excluded.payload`)
        .run(parsed.shopId, owner, next.version, JSON.stringify(next));
      // 自动开关变化不重新处理历史反馈，也不打断商家主动发起的改写。
      const affected = db.prepare(`SELECT payload FROM b2_reply_tasks
        WHERE owner=? AND shop=? AND source_key IS NOT NULL AND json_extract(payload,'$.mode')='feedback'
        AND (json_extract(payload,'$.automation') IS NOT NULL OR (? AND (
          json_extract(payload,'$.run') IS NOT NULL OR json_extract(payload,'$.approvedVersion') IS NOT NULL
          OR json_extract(payload,'$.analysis') IS NOT NULL OR json_extract(payload,'$.replyNote') <> ''
          OR json_array_length(payload,'$.questions') > 0)))`).all(owner, parsed.shopId, Number(writingChanged));
      for (const row of affected) {
        const task = storedTask(String(row.payload));
        const wasRunning = Boolean(task.run);
        if (task.automation || wasRunning) stopRun(task);
        if (wasRunning) task.runError = "门店回复设置已更新，请按新设置重新生成。";
        if (writingChanged) {
          clearAnalysis(task);
          revokeApproval(task);
        }
        touch(task);
        saveTask(db, owner, task);
      }
      return next;
    }));
}

/** 按原始提交时间分页，先联查真实任务再筛选，避免超过旧上限的任务显示为未起草。 */
export function getB2Workspace(
  owner: string, shopId?: string | null, page = 1, tab: "pending" | "history" = "pending",
): B2Workspace {
  const shops = listOwnedShops(owner).map(/** 仅返回切换门店需要的字段。 */ ({ merchant }: ShopConfig) =>
    ({ id: merchant.id, name: merchant.name, categoryLabel: merchant.categoryLabel }));
  const currentShop = shopId ? shops.find(/** 指定门店不可静默回退。 */ (shop): boolean => shop.id === shopId) : shops[0];
  if (shopId && !currentShop) throw new ShopError(404, "找不到可管理的门店。");
  const workspace: B2Workspace = {
    shops, currentShop: currentShop ?? null, feedbacks: [], tasks: [], preferences: { ...EMPTY_B2_PREFERENCES, examples: [] },
    page: 1, total: 0, pendingCount: 0, historyCount: 0,
  };
  if (!currentShop) return workspace;
  const { id } = currentShop;
  return withB2Db(/** 关联当前页的门店设置与回复任务。 */ (db: DatabaseSync): B2Workspace =>
    transaction(db, /** 计数、分页和过期运行恢复使用同一快照。 */ (): B2Workspace => {
      workspace.preferences = preferencesFromDb(db, owner, id);
      if (!hasB2FeedbackTable(db)) return workspace;
      const source = B2_FEEDBACK_FROM + " AND f.shop=?";
      const counts = db.prepare(`SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE ${B2_HISTORY}) AS history ${source}`).get(owner, id);
      workspace.historyCount = Number(counts?.history ?? 0);
      workspace.pendingCount = Number(counts?.n ?? 0) - workspace.historyCount;
      workspace.total = tab === "history" ? workspace.historyCount : workspace.pendingCount;
      workspace.page = Math.max(1, Math.min(page, Math.ceil(workspace.total / B2_PAGE_SIZE)));
      const filter = tab === "history" ? B2_HISTORY : "NOT " + B2_HISTORY;
      const rows = db.prepare(`SELECT f.visit,f.payload,t.payload AS task ${source} AND ${filter}
        ORDER BY json_extract(f.payload,'$.submitted') DESC, f.rowid DESC LIMIT ? OFFSET ?`)
        .all(owner, id, B2_PAGE_SIZE, (workspace.page - 1) * B2_PAGE_SIZE);
      for (const row of rows) {
        workspace.feedbacks.push(asReview(id, String(row.visit), String(row.payload)));
        if (row.task) workspace.tasks.push(recoverExpired(db, owner, storedTask(String(row.task))));
      }
      return workspace;
    }));
}

/** 已有写事务中按访问号创建或复用本店低分反馈任务，避免人工与自动起草各建一份。 */
export function findOrCreateB2Task(db: DatabaseSync, owner: string, shopId: string, feedbackId: string): B2Task {
  const row = hasB2FeedbackTable(db) && db.prepare(`SELECT f.payload,t.payload AS task ${B2_FEEDBACK_FROM}
    AND f.shop=? AND f.visit=?`).get(owner, shopId, feedbackId);
  if (!row) throw new ShopError(404, "找不到本店可处理的内部反馈。");
  if (row.task) return recoverExpired(db, owner, storedTask(String(row.task)));
  const review = asReview(shopId, feedbackId, String(row.payload));
  const now = new Date().toISOString();
  const task: B2Task = {
    id: randomUUID(), shopId, mode: "feedback", title: review.text.replace(/\s+/gu, " ").slice(0, 36),
    review, facts: { ...EMPTY_B2_FACTS }, decision: null, automation: null,
    draft: "", draftVersion: 0, approvedVersion: null, approvedAt: null, copiedAt: null, manuallyRepliedAt: null,
    copiedDraftVersion: null, repliedDraftVersion: null, repliedDraft: "",
    handlingStatus: "pending", handlingNote: "", replyNote: "", analysis: null, questions: [], messages: [],
    revision: 1, run: null, runError: null, createdAt: now, updatedAt: now,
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
          if (task.decision) throw new ShopError(409, "此反馈已有决定，请先移回待确认。");
          if (scope === "batch" && !b2CanBatch(task)) throw new ShopError(409, "存在需单独核实或尚未就绪的回复，请重新选择。");
          if (action === "adopt" && !task.draft.trim()) throw new ShopError(409, "请先准备完整的回复正文。");
          task.decision = { kind: action, at, draftVersion: task.draftVersion, draft: task.draft };
        }
        if (task.automation) stopRun(task);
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
          task.replyNote = "";
          task.draftVersion++;
          task.decision = null;
          revokeApproval(task);
          break;
        case "save_facts":
          if (JSON.stringify(task.facts) === JSON.stringify(patch.facts)) return task;
          stopRun(task);
          task.facts = patch.facts;
          clearAnalysis(task);
          task.decision = null;
          revokeApproval(task);
          break;
        case "copied":
        case "mark_replied":
          if (!task.draft || patch.draftVersion !== task.draftVersion) {
            throw new ShopError(409, "回复版本已更新，请使用当前草稿再操作。");
          }
          if (patch.action === "copied") {
            task.copiedAt = new Date().toISOString();
            task.copiedDraftVersion = task.draftVersion;
          } else {
            task.automation = null;
            task.manuallyRepliedAt = new Date().toISOString();
            task.repliedDraftVersion = task.draftVersion;
            task.repliedDraft = task.draft;
          }
          break;
        case "set_handling":
          if (patch.handlingStatus === "resolved" && !patch.handlingNote.trim()) {
            throw new ShopError(422, "请补充实际处理结果，再登记为已解决。");
          }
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

/** 将商家本轮输入先持久保存，接管自动起草并取得手动运行租约。 */
export function beginB2Run(owner: string, id: string, input: unknown): B2Task {
  const parsed = b2SendMessageSchema.parse(input);
  return withB2Db(/** 调用者在事务结束后执行模型。 */ (db: DatabaseSync): B2Task =>
    transaction(db, /** 仅最新任务版本可启动新一轮改写。 */ (): B2Task => {
      const task = recoverExpired(db, owner, taskRow(db, owner, id));
      if (parsed.revision !== task.revision) throw new ShopError(409, "任务已有更新，请重新载入后再发送。");
      if (task.run && !task.automation) throw new ShopError(409, "正在生成这条回复，请等待完成或先停止。");
      if (task.messages.length >= 160) throw new ShopError(422, "当前任务的讨论已较长，请保存需要的内容后继续人工编辑。");
      const now = new Date().toISOString();
      task.messages.push({ id: randomUUID(), role: "user", kind: "message", content: parsed.message, createdAt: now });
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

/** 只有仍持有同一租约的生成结果可以提交，编辑或取消后的迟到结果被拒绝。 */
export function finishB2Run(owner: string, id: string, runId: string, output: B2GenerationResult): B2Task {
  const result = b2GenerationResultSchema.parse(output);
  return withB2Db(/** 自动和人工生成共用完成入口。 */ (db: DatabaseSync): B2Task =>
    transaction(db, /** 写入审校后的新稿，清除旧稿的决策。 */ (): B2Task => {
      const task = recoverExpired(db, owner, taskRow(db, owner, id));
      if (task.run?.id !== runId) throw new ShopError(409, "这次生成已停止或任务已有新编辑，未覆盖当前内容。");
      if (result.draft !== task.draft) {
        task.draft = result.draft;
        task.draftVersion++;
      }
      task.analysis = result.analysis;
      task.questions = result.questions;
      task.replyNote = result.message;
      if (result.message) task.messages.push({
        id: randomUUID(), role: "assistant", kind: "message", content: result.message, createdAt: new Date().toISOString(),
      });
      stopRun(task);
      task.decision = null;
      revokeApproval(task);
      touch(task);
      saveTask(db, owner, task);
      return task;
    }));
}

/** 手工改写失败只登记可读错误，已有稿件、审核决定与商家输入继续保留。 */
export function failB2Run(owner: string, id: string, runId: string, message: string): B2Task {
  return withB2Db(/** 只处理当前请求持有的运行。 */ (db: DatabaseSync): B2Task =>
    transaction(db, /** 迟到失败不得中断后来的生成。 */ (): B2Task => {
      const task = recoverExpired(db, owner, taskRow(db, owner, id));
      if (task.run?.id !== runId) return task;
      stopRun(task);
      task.runError = message;
      task.messages.push({ id: randomUUID(), role: "assistant", kind: "error", content: message, createdAt: new Date().toISOString() });
      touch(task);
      saveTask(db, owner, task);
      return task;
    }));
}

/** 只取同店近期内部反馈、实际登记回复的快照或旧版确认稿，不把采纳、复制或预演当成已回复样例。 */
export function getB2GenerationContext(owner: string, task: B2Task): Omit<B2GenerationInput, "requestId" | "signal"> {
  const shop = requireOwnedShop(owner, task.shopId);
  return withB2Db(/** 在授权门店的有限历史记录中读取模型所需上下文。 */ (db: DatabaseSync) => {
    const current = taskRow(db, owner, task.id);
    if (current.shopId !== task.shopId) throw new ShopError(404, "找不到本店可处理的评价任务。");
    if (current.run?.id !== task.run?.id) throw new ShopError(409, "回复任务已有更新，请重新核对。");
    const preferences = preferencesFromDb(db, owner, task.shopId);
    const relatedFeedback = hasB2FeedbackTable(db) ? db.prepare(`SELECT visit,payload FROM store_feedback
      WHERE shop=? AND visit<>? AND json_extract(payload,'$.score') IN (1,2)
      ORDER BY json_extract(payload,'$.submitted') DESC, rowid DESC LIMIT 30`)
      .all(task.shopId, current.review.id).map(/** 按当前门店和底层访问号还原反馈。 */ (row): B2Review =>
        asReview(task.shopId, String(row.visit), String(row.payload))) : [];
    const acceptedReplies = db.prepare(`SELECT t.payload ${B2_FEEDBACK_FROM} AND t.shop=? AND t.id<>?
      AND (json_extract(t.payload,'$.manuallyRepliedAt') IS NOT NULL
        OR (json_extract(t.payload,'$.approvedVersion')=json_extract(t.payload,'$.draftVersion')
          AND json_extract(t.payload,'$.draftVersion')>0)) ORDER BY t.updated DESC LIMIT 8`)
      .all(owner, task.shopId, current.id).map(/** 登记实际回复的任务只能使用当时的快照。 */ (row) => {
        const accepted = storedTask(String(row.payload));
        return { reviewText: accepted.review.text, reply: accepted.manuallyRepliedAt ? accepted.repliedDraft ?? "" : accepted.draft };
      }).filter(/** 缺失历史正文时不回退到当前稿。 */ (item): boolean => !!item.reply.trim());
    return { task: current, shop, preferences, relatedFeedback, acceptedReplies };
  });
}
