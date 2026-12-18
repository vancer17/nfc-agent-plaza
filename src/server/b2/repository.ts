/** B2 任务与门店回复偏好的持久化；以经营者和门店授权、短事务及版本控制避免覆盖编辑。 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  b2CreateTaskSchema, b2GenerationResultSchema, b2SavePreferencesSchema, b2SendMessageSchema, b2TaskPatchSchema,
  EMPTY_B2_FACTS, EMPTY_B2_PREFERENCES,
  type B2GenerationResult, type B2Preferences, type B2Review, type B2Task, type B2Workspace,
} from "@/domain/b2/schema";
import type { ShopConfig } from "@/domain/shops";
import { readActivity, type StoreFeedback } from "@/server/shops/activity";
import { listOwnedShops, requireOwnedShop, withShopDb } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";

/** 超过租约的任务可重新发起，模型迟到结果无法覆盖后来编辑。 */
export const B2_RUN_LEASE_MS = 120_000;
const EXPIRED_MESSAGE = "上次生成未能完成，已保留草稿和补充内容，可以重试。";

/** 在门店库中保存独立任务；预演不写入顾客反馈表。 */
function withB2Db<T>(run: (db: DatabaseSync) => T): T {
  return withShopDb(db => {
    db.exec(`CREATE TABLE IF NOT EXISTS b2_reply_tasks (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, shop TEXT NOT NULL REFERENCES shops(id),
      source_key TEXT, payload TEXT NOT NULL, updated TEXT NOT NULL,
      UNIQUE(owner,shop,source_key));
      CREATE INDEX IF NOT EXISTS b2_tasks_owner_shop ON b2_reply_tasks(owner,shop,updated DESC);
      CREATE TABLE IF NOT EXISTS b2_reply_preferences (
      shop TEXT PRIMARY KEY REFERENCES shops(id), owner TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL);`);
    return run(db);
  });
}

/** 只在同步数据操作期间持锁，模型调用始终在事务之外。 */
function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try { const value = run(); db.exec("COMMIT"); return value; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}

function saveTask(db: DatabaseSync, owner: string, task: B2Task): void {
  db.prepare("UPDATE b2_reply_tasks SET payload=?,updated=? WHERE id=? AND owner=?")
    .run(JSON.stringify(task), task.updatedAt, task.id, owner);
}

/** 为旧任务补齐事件快照；旧实现只在正文未改时保留这些时间，因此可对应当前版本。 */
function storedTask(payload: string): B2Task {
  const task = JSON.parse(payload) as B2Task;
  return {
    ...task,
    copiedDraftVersion: task.copiedDraftVersion === undefined ? (task.copiedAt ? task.draftVersion : null) : task.copiedDraftVersion,
    repliedDraftVersion: task.repliedDraftVersion === undefined ? (task.manuallyRepliedAt ? task.draftVersion : null) : task.repliedDraftVersion,
    repliedDraft: task.repliedDraft === undefined ? (task.manuallyRepliedAt ? task.draft : "") : task.repliedDraft,
  };
}

/** 店员的具体授权范围。演示及管理员不另加门店限制。 */
type ShopScope = readonly string[] | null;

/** 请求体中的门店在解析后单独校验，禁止凭其他门店 ID 切换上下文。 */
function scopedShop(owner: string, id: string, shopIds?: ShopScope): ShopConfig {
  if (shopIds && !shopIds.includes(id)) throw new ShopError(404, "找不到可管理的门店。");
  return requireOwnedShop(owner, id);
}

/** 直达任务按库中实际门店鉴权，避免在拒绝访问前触发任务状态修复。 */
function taskRow(db: DatabaseSync, owner: string, id: string, shopIds?: ShopScope): B2Task {
  const row = db.prepare(`SELECT t.payload FROM b2_reply_tasks t
    JOIN shops s ON s.id=t.shop AND s.owner=t.owner WHERE t.id=? AND t.owner=?
    AND (? IS NULL OR t.shop IN (SELECT value FROM json_each(?)))`)
    .get(id, owner, shopIds ? 1 : null, JSON.stringify(shopIds ?? []));
  if (!row) throw new ShopError(404, "找不到可处理的评价任务。");
  return storedTask(String(row.payload));
}

function touch(task: B2Task): void {
  task.revision++;
  task.updatedAt = new Date().toISOString();
}

/** 只撤销旧版文案确认；复制和真实回复属于已发生的事件，独立保留。 */
function revokeApproval(task: B2Task): void {
  task.approvedVersion = null;
  task.approvedAt = null;
}

/** 读取时恢复过期运行；保留商家输入，不伪造模型正文。 */
function recoverExpired(db: DatabaseSync, owner: string, task: B2Task): B2Task {
  if (task.run && Date.now() - Date.parse(task.run.startedAt) >= B2_RUN_LEASE_MS) {
    task.run = null;
    task.runError = EXPIRED_MESSAGE;
    task.messages.push({ id: randomUUID(), role: "assistant", kind: "error", content: EXPIRED_MESSAGE, createdAt: new Date().toISOString() });
    touch(task);
    saveTask(db, owner, task);
  }
  return task;
}

function preferencesFromDb(db: DatabaseSync, owner: string, shopId: string): B2Preferences {
  const row = db.prepare("SELECT payload,version FROM b2_reply_preferences WHERE shop=? AND owner=?").get(shopId, owner);
  return row ? { ...JSON.parse(String(row.payload)) as B2Preferences, version: Number(row.version) } : { ...EMPTY_B2_PREFERENCES, examples: [] };
}

function asReview(feedback: StoreFeedback): B2Review {
  return {
    id: feedback.feedbackId, shopId: feedback.shopId, shopName: feedback.shopName,
    sourceKind: "internal_feedback", sourceLabel: "店内内部反馈", text: feedback.text,
    score: feedback.score, submitted: feedback.submitted, pointLabel: feedback.pointLabel, itemName: feedback.itemName,
  };
}

/** B2 首期仅处理内部反馈；顾客确认的高分草稿不会被当作平台已发布评价。 */
export function listB2Feedback(owner: string, shopId: string): B2Review[] {
  const shop = requireOwnedShop(owner, shopId);
  return readActivity([shop]).feedbacks.filter(item => item.score < 3).map(asReview);
}

export function getB2Preferences(owner: string, shopId: string): B2Preferences {
  requireOwnedShop(owner, shopId);
  return withB2Db(db => preferencesFromDb(db, owner, shopId));
}

/** 同一门店的偏好按版本保存，防止另一窗口静默覆盖。 */
export function saveB2Preferences(owner: string, input: unknown, shopIds?: ShopScope): B2Preferences {
  const parsed = b2SavePreferencesSchema.parse(input);
  scopedShop(owner, parsed.shopId, shopIds);
  return withB2Db(db => transaction(db, () => {
    const prior = preferencesFromDb(db, owner, parsed.shopId);
    if (prior.version !== parsed.version) throw new ShopError(409, "回复设置已更新，请重新载入后再保存。");
    const next: B2Preferences = {
      // 修改语气时不清空未展示的历史设置。
      voice: parsed.voice, policy: parsed.policy ?? prior.policy, contact: parsed.contact ?? prior.contact,
      examples: parsed.examples, version: prior.version + 1,
    };
    if (JSON.stringify({ ...prior, version: 0 }) === JSON.stringify({ ...next, version: 0 })) return prior;
    db.prepare(`INSERT INTO b2_reply_preferences(shop,owner,version,payload) VALUES(?,?,?,?)
      ON CONFLICT(shop) DO UPDATE SET owner=excluded.owner,version=excluded.version,payload=excluded.payload`)
      .run(parsed.shopId, owner, next.version, JSON.stringify(next));
    // 设置改变后取消旧运行并保留现有稿和实际处理记录，下一次改写采用新偏好。
    const affected = db.prepare("SELECT payload FROM b2_reply_tasks WHERE owner=? AND shop=?").all(owner, parsed.shopId);
    for (const row of affected) {
      const task = storedTask(String(row.payload));
      if (!task.run && !task.draft) continue;
      const wasRunning = Boolean(task.run);
      task.run = null;
      task.runError = wasRunning ? "门店回复设置已更新，请按新设置重新生成。" : null;
      task.analysis = null;
      task.replyNote = "";
      task.questions = [];
      revokeApproval(task);
      touch(task);
      saveTask(db, owner, task);
    }
    return next;
  }));
}

/** 返回当前经营者可管理的店铺和所选门店的任务；指定无权限门店不会静默切换。 */
export function getB2Workspace(owner: string, shopId?: string | null, shopIds?: ShopScope): B2Workspace {
  const owned = listOwnedShops(owner, shopIds);
  const selected = shopId ? owned.find(shop => shop.merchant.id === shopId) : owned[0];
  if (shopId && !selected) throw new ShopError(404, "找不到可管理的门店。");
  const option = (shop: ShopConfig) => ({ id: shop.merchant.id, name: shop.merchant.name, categoryLabel: shop.merchant.categoryLabel });
  if (!selected) return { shops: [], currentShop: null, feedbacks: [], tasks: [], preferences: { ...EMPTY_B2_PREFERENCES, examples: [] } };
  const id = selected.merchant.id;
  const feedbacks = readActivity([selected]).feedbacks.filter(feedback => feedback.score < 3).map(asReview);
  return withB2Db(db => transaction(db, () => ({
    shops: owned.map(option), currentShop: option(selected), feedbacks,
    tasks: db.prepare("SELECT payload FROM b2_reply_tasks WHERE owner=? AND shop=? ORDER BY updated DESC LIMIT 200")
      .all(owner, id).map(row => recoverExpired(db, owner, storedTask(String(row.payload)))),
    preferences: preferencesFromDb(db, owner, id),
  })));
}

/** 同一条真实反馈只创建一个处理任务；预演始终拥有自己的任务 ID。 */
export function createB2Task(owner: string, input: unknown, shopIds?: ShopScope): B2Task {
  const parsed = b2CreateTaskSchema.parse(input);
  const shop = scopedShop(owner, parsed.shopId, shopIds);
  let feedback: B2Review | undefined;
  if (parsed.mode === "feedback") {
    feedback = listB2Feedback(owner, parsed.shopId).find(item => item.id === parsed.feedbackId);
    if (!feedback) throw new ShopError(404, "找不到本店可处理的内部反馈。");
  }
  return withB2Db(db => transaction(db, () => {
    const sourceKey = parsed.mode === "feedback" ? "feedback:" + parsed.feedbackId : null;
    if (sourceKey) {
      const prior = db.prepare("SELECT id FROM b2_reply_tasks WHERE owner=? AND shop=? AND source_key=?").get(owner, parsed.shopId, sourceKey);
      if (prior) return recoverExpired(db, owner, taskRow(db, owner, String(prior.id), shopIds));
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    const review: B2Review = feedback ?? {
      id: "rehearsal:" + id, shopId: shop.merchant.id, shopName: shop.merchant.name,
      sourceKind: "rehearsal", sourceLabel: "模拟场景",
      text: parsed.mode === "rehearsal" ? parsed.scenario.text : "",
      score: parsed.mode === "rehearsal" ? parsed.scenario.score : null,
      submitted: null, pointLabel: "", itemName: null,
    };
    const task: B2Task = {
      id, shopId: shop.merchant.id, mode: parsed.mode, title: review.text.replace(/\s+/gu, " ").slice(0, 36),
      review, facts: parsed.mode === "rehearsal" ? {
        verifiedFacts: parsed.scenario.verifiedFacts, authorizedActions: parsed.scenario.authorizedActions,
        completedActions: parsed.scenario.completedActions,
      } : { ...EMPTY_B2_FACTS },
      draft: "", draftVersion: 0, approvedVersion: null, approvedAt: null, copiedAt: null, manuallyRepliedAt: null,
      copiedDraftVersion: null, repliedDraftVersion: null, repliedDraft: "",
      handlingStatus: "pending", handlingNote: "", replyNote: "", analysis: null, questions: [], messages: [],
      revision: 1, run: null, runError: null, createdAt: now, updatedAt: now,
    };
    db.prepare("INSERT INTO b2_reply_tasks(id,owner,shop,source_key,payload,updated) VALUES(?,?,?,?,?,?)")
      .run(id, owner, task.shopId, sourceKey, JSON.stringify(task), now);
    return task;
  }));
}

export function getB2Task(owner: string, id: string, shopIds?: ShopScope): B2Task {
  return withB2Db(db => transaction(db, () => recoverExpired(db, owner, taskRow(db, owner, id, shopIds))));
}

/** 业务编辑只替换明确指定的字段，不允许客户端直接写批准或模型运行状态。 */
export function patchB2Task(owner: string, id: string, input: unknown, shopIds?: ShopScope): B2Task {
  const patch = b2TaskPatchSchema.parse(input);
  return withB2Db(db => transaction(db, () => {
    const task = recoverExpired(db, owner, taskRow(db, owner, id, shopIds));
    // 复制只登记浏览器已完成的事件，按正文版本核对，不与生成启动争抢编辑版本。
    if (patch.action !== "copied" && patch.revision !== task.revision) throw new ShopError(409, "任务已有更新，请重新载入后再操作。");
    if (task.run && !["save_draft", "save_facts", "cancel_run", "copied"].includes(patch.action)) {
      throw new ShopError(409, "回复仍在生成，请稍后操作或先停止本次生成。");
    }
    switch (patch.action) {
      case "save_draft":
        if (task.draft !== patch.draft) {
          task.run = null;
          task.runError = null;
          task.draft = patch.draft;
          task.replyNote = "";
          task.draftVersion++;
          revokeApproval(task);
        }
        break;
      case "save_facts":
        if (JSON.stringify(task.facts) !== JSON.stringify(patch.facts)) {
          task.run = null;
          task.runError = null;
          task.facts = patch.facts;
          task.analysis = null;
          task.replyNote = "";
          task.questions = [];
          revokeApproval(task);
        }
        break;
      case "confirm":
        if (!task.draft || patch.draftVersion !== task.draftVersion) throw new ShopError(409, "请确认当前版本的完整回复。");
        task.approvedVersion = task.draftVersion;
        task.approvedAt = new Date().toISOString();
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
          task.manuallyRepliedAt = new Date().toISOString();
          task.repliedDraftVersion = task.draftVersion;
          task.repliedDraft = task.draft;
        }
        break;
      case "set_handling":
        if (patch.handlingStatus === "resolved" && !patch.handlingNote.trim()) throw new ShopError(422, "请补充实际处理结果，再登记为已解决。");
        task.handlingStatus = patch.handlingStatus;
        task.handlingNote = patch.handlingNote;
        break;
      case "cancel_run":
        task.run = null;
        task.runError = null;
        break;
    }
    if (patch.action === "copied") task.updatedAt = new Date().toISOString();
    else touch(task);
    saveTask(db, owner, task);
    return task;
  }));
}

/** 将商家本轮输入先持久保存，再取得短期运行租约；调用者在返回后执行模型。 */
export function beginB2Run(owner: string, id: string, input: unknown, shopIds?: ShopScope): B2Task {
  const parsed = b2SendMessageSchema.parse(input);
  return withB2Db(db => transaction(db, () => {
    const task = recoverExpired(db, owner, taskRow(db, owner, id, shopIds));
    if (parsed.revision !== task.revision) throw new ShopError(409, "任务已有更新，请重新载入后再发送。");
    if (task.run) throw new ShopError(409, "正在生成这条回复，请等待完成或先停止。");
    if (task.messages.length >= 160) throw new ShopError(422, "当前任务的讨论已较长，请保存需要的内容后继续人工编辑。");
    const now = new Date().toISOString();
    task.messages.push({ id: randomUUID(), role: "user", kind: "message", content: parsed.message, createdAt: now });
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
  return withB2Db(db => transaction(db, () => {
    const task = recoverExpired(db, owner, taskRow(db, owner, id));
    if (!task.run || task.run.id !== runId) throw new ShopError(409, "这次生成已停止或任务已有新编辑，未覆盖当前内容。");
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
    task.run = null;
    task.runError = null;
    revokeApproval(task);
    touch(task);
    saveTask(db, owner, task);
    return task;
  }));
}

/** 模型失败只登记可读错误；已有草稿与商家输入继续保留。 */
export function failB2Run(owner: string, id: string, runId: string, message: string): B2Task {
  return withB2Db(db => transaction(db, () => {
    const task = recoverExpired(db, owner, taskRow(db, owner, id));
    if (task.run?.id !== runId) return task;
    task.run = null;
    task.runError = message;
    task.messages.push({ id: randomUUID(), role: "assistant", kind: "error", content: message, createdAt: new Date().toISOString() });
    touch(task);
    saveTask(db, owner, task);
    return task;
  }));
}

/** 只取同店实际登记回复的正文快照或旧版已确认稿；预演不作为事实或风格样本。 */
export function getB2GenerationContext(owner: string, task: B2Task) {
  const shop = requireOwnedShop(owner, task.shopId);
  const preferences = getB2Preferences(owner, task.shopId);
  const relatedFeedback = listB2Feedback(owner, task.shopId).filter(review => review.id !== task.review.id).slice(0, 30);
  const acceptedReplies = withB2Db(db => db.prepare(`SELECT payload FROM b2_reply_tasks
    WHERE owner=? AND shop=? AND id<>? AND json_extract(payload,'$.mode')='feedback'
    AND (json_extract(payload,'$.manuallyRepliedAt') IS NOT NULL
      OR (json_extract(payload,'$.approvedVersion')=json_extract(payload,'$.draftVersion')
        AND json_extract(payload,'$.draftVersion')>0)) ORDER BY updated DESC LIMIT 8`)
    .all(owner, task.shopId, task.id).map(row => {
      const accepted = storedTask(String(row.payload));
      return { reviewText: accepted.review.text, reply: accepted.repliedDraft || accepted.draft };
    }).filter(item => item.reply.trim()));
  return { task, shop, preferences, relatedFeedback, acceptedReplies };
}
