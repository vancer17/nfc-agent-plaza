/** B2 任务的归属、事实与草稿版本、运行恢复和真实反馈隔离验收。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import {
  B2_PAGE_SIZE, b2BatchState, b2CanBatch, b2Status, b2TaskRisk,
  type B2Analysis, type B2Message, type B2ReviewInput, type B2Task,
} from "@/domain/b2/schema";
import type { ShopConfig } from "@/domain/shops";
import { applyB2Batch, getB2BatchProgress } from "./batch";
import { b2DeliverySchema, type B2Delivery } from "./delivery";
import { claimB2Draft } from "./queue";
import { readActivity, recordVisit } from "@/server/shops/activity";
import { createShop, saveShop, withShopDb } from "@/server/shops/store";
import { reviewReady } from "../../../test/fixtures/review";
import {
  B2_RUN_LEASE_MS, beginB2Run, createB2Task, failB2Run, finishB2Run,
  getB2GenerationContext, getB2Task, getB2Workspace, importB2Reviews, patchB2Task, reviewB2Tasks, saveB2Preferences,
} from "./repository";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "b2-replies-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function shop(owner = "owner", name = "青禾小馆") {
  const initial = createShop(owner, { name, category: "restaurant" });
  return saveShop(owner, initial.merchant.id, reviewReady({ ...initial, status: "active", enabledApps: ["a1"] }));
}

function feedbackTask() {
  const store = shop();
  const feedbackId = randomUUID();
  recordVisit(store.cards[0].cardId, feedbackId, { score: 2, text: "味道还不错，等了四十分钟，催了两次。", itemId: null, tagIds: [] });
  const task = createB2Task("owner", { shopId: store.merchant.id, mode: "feedback", feedbackId });
  return { store, feedbackId, task };
}

/** 用正式交付契约构造生成的回复，普通新稿不附带说明。 */
function result(draft: string = "谢谢您认可菜品，也很抱歉让您等了这么久。", needsHuman: boolean = false): B2Delivery {
  return b2DeliverySchema.parse({ needsHuman, draft });
}

/** 旧分析与补问仅存在于历史任务 JSON，不经新稿交付协议写入。 */
function legacyAnalysis(task: B2Task, questions: string[]): B2Task {
  const analysis: B2Analysis = {
    summary: "评价包含口味认可和等待投诉。",
    topics: [{ name: "等待", sentiment: "negative", evidence: "等了四十分钟" }],
    usedSources: ["当前顾客原文"], missingFacts: ["尚未核实等待原因"],
    suggestedActions: ["核对当时出餐情况"], needsHuman: false,
  };
  withShopDb(/** 在真实任务上恢复旧版完整分析。 */ (db: DatabaseSync): void => {
    db.prepare(`UPDATE b2_reply_tasks SET payload=json_set(json_remove(payload,'$.generatedDraft'),
      '$.analysis',json(?),'$.questions',json(?)) WHERE id=?`)
      .run(JSON.stringify(analysis), JSON.stringify(questions), task.id);
  });
  const stored = getB2Task("owner", task.id);
  expect(stored.analysis).toEqual(analysis);
  expect(stored.questions).toEqual(questions);
  return stored;
}

/** 通过正式手动入口领取本次任务，读取生成资料与交付使用同一个运行编号。 */
function startDraft(task: B2Task): B2Task {
  return beginB2Run("owner", task.id, { action: "draft", revision: task.revision });
}

/** 写入生成的草稿，返回后续编辑所需的任务版本。 */
function generated(task: B2Task): B2Task {
  const running = startDraft(task);
  if (!running.run) throw new Error("缺少起草运行。");
  return finishB2Run("owner", task.id, running.run.id, result());
}

/** 旧确认只从持久化记录读取，正式接口不再写入。 */
function legacyConfirmed(task: B2Task): B2Task {
  withShopDb(/** 旧确认没有生成版本，不能沿用建立夹具时的成功交付标记。 */ (db: DatabaseSync): void => {
    db.prepare(`UPDATE b2_reply_tasks SET payload=json_set(json_remove(payload,'$.generatedDraft'),
      '$.approvedVersion',?,'$.approvedAt',?) WHERE id=?`).run(task.draftVersion, new Date().toISOString(), task.id);
  });
  return getB2Task("owner", task.id);
}

/** 用真实低分反馈建立另一条任务，便于核对同店和跨店范围。 */
function anotherTask(store: ShopConfig, text = "晚餐等的时间比较长。"): B2Task {
  const feedbackId = randomUUID();
  recordVisit(store.cards[0].cardId, feedbackId, { score: 1, text, itemId: null, tagIds: [] });
  return createB2Task("owner", { shopId: store.merchant.id, mode: "feedback", feedbackId });
}

/** 只提交界面核对过的任务标识与两项版本，不由前端提供正文或审核结果。 */
function decision(tasks: B2Task[], action: B2ReviewInput["action"], scope: B2ReviewInput["scope"] = "single"): B2ReviewInput {
  return {
    shopId: tasks[0].shopId, action, scope,
    items: tasks.map(/** 读取每项审核时的版本。 */ ({ id, revision, draftVersion }: B2Task) => ({ id, revision, draftVersion })),
  };
}

it("空工作区不植入门店或模拟反馈；指定无权限门店明确拒绝", () => {
  expect(getB2Workspace("owner")).toMatchObject({ shops: [], currentShop: null, feedbacks: [], tasks: [] });
  const store = shop("other");
  expect(() => getB2Workspace("owner", store.merchant.id)).toThrow(/找不到/);
});

it("真实反馈使用底层稳定ID，重复进入同一反馈复用任务，旧payload也能正确读取", () => {
  const { store, feedbackId, task } = feedbackTask();
  withShopDb(db => db.prepare("UPDATE store_feedback SET payload=json_remove(payload,'$.feedbackId') WHERE visit=?").run(feedbackId));
  expect(readActivity([store]).feedbacks[0].feedbackId).toBe(feedbackId);
  expect(task.review).toMatchObject({ id: feedbackId, sourceKind: "internal_feedback", text: "味道还不错，等了四十分钟，催了两次。" });
  expect(createB2Task("owner", { shopId: store.merchant.id, mode: "feedback", feedbackId }).id).toBe(task.id);
  expect(getB2Workspace("owner").tasks).toHaveLength(1);
});

it("高分顾客主动提交内容也可起草，另一家门店的反馈仍然隔离", () => {
  const { store, feedbackId } = feedbackTask();
  const positive = randomUUID();
  recordVisit(store.cards[0].cardId, positive, { score: 5, text: "这次分量很足。", itemId: null, tagIds: [store.facts.find(item => item.enabled)!.id] });
  expect(getB2Workspace("owner").feedbacks).toHaveLength(2);
  const high = createB2Task("owner", { shopId: store.merchant.id, mode: "feedback", feedbackId: positive });
  expect(high.review.score).toBe(5);
  expect(high.automation).toBeNull();
  expect(generated(high).draft).not.toBe("");
  const another = shop("owner", "另一家店");
  expect(() => createB2Task("owner", { shopId: another.merchant.id, mode: "feedback", feedbackId })).toThrow(/内部反馈/);
});

it("旧预演保留在库中，但新建、按编号访问、审核、生成与样例读取全部隔离",
  /** 覆盖历史任务直达链接和旧版创建请求。 */ (): void => {
    const { store, task } = feedbackTask();
    const before = readActivity([store]);
    const legacy: B2Task = { ...task, mode: "rehearsal", id: randomUUID(), draft: "仅供预演",
      review: { ...task.review, sourceKind: "rehearsal" }, manuallyRepliedAt: task.createdAt, automation: null };
    withShopDb(/** 模拟旧版本保存的独立预演。 */ db =>
      db.prepare("INSERT INTO b2_reply_tasks(id,owner,shop,payload,updated) VALUES(?,?,?,?,?)")
        .run(legacy.id, "owner", task.shopId, JSON.stringify(legacy), task.updatedAt));
    expect(/** 创建入口拒绝模拟模式。 */ () => createB2Task("owner", {
      shopId: task.shopId, mode: "rehearsal", scenario: { text: "模拟反馈", score: 1 },
    })).toThrow();
    expect(/** 详情接口不返回预演。 */ () => getB2Task("owner", legacy.id)).toThrow(/找不到/);
    expect(/** 禁止旧任务继续编辑。 */ () => patchB2Task("owner", legacy.id,
      { action: "save_draft", revision: 1, draft: "新稿" })).toThrow(/找不到/);
    expect(/** 禁止预演发起生成。 */ (): B2Task => startDraft(legacy)).toThrow(/找不到/);
    expect(/** 禁止通过审核入口恢复预演。 */ () => reviewB2Tasks("owner", decision([legacy], "reopen"))).toThrow(/找不到/);
    expect(readActivity([store])).toEqual(before);
    expect(getB2Workspace("owner")).toMatchObject({ tasks: [{ id: task.id }], historyCount: 0 });
    expect(getB2GenerationContext("owner", startDraft(task)).readExamples({ limit: 4 })).toEqual([]);
    expect(withShopDb(/** 保留历史快照供离线归档。 */ db =>
      db.prepare("SELECT payload FROM b2_reply_tasks WHERE id=?").get(legacy.id)?.payload)).toBe(JSON.stringify(legacy));
  });

it("其他经营者不能读取、修改或生成同一任务，不能获取门店偏好", /** 通过仓储核对经营者归属。 */ (): void => {
  const { store, task } = feedbackTask();
  expect(/** 仅凭任务编号不能读取详情。 */ (): B2Task => getB2Task("other", task.id)).toThrow(/找不到/);
  expect(/** 即使掌握版本也不能改写他店任务。 */ (): B2Task =>
    patchB2Task("other", task.id, { action: "save_draft", revision: task.revision, draft: "改写" })).toThrow(/找不到/);
  expect(/** 越权者不能获取执行租约。 */ (): B2Task => beginB2Run("other", task.id, { action: "draft", revision: task.revision })).toThrow(/找不到/);
  expect(/** 指定他店时工作台不能返回该店偏好。 */ (): void => {
    getB2Workspace("other", store.merchant.id);
  }).toThrow(/找不到/);
});

it("写回前复验交付契约，缺失核实判定、拒稿、空正文和旧分析均不能改动任务",
  /** 模拟校验后的对象在传递途中被改动，未通过最终检查时旧稿与运行保持原样。 */
  (): void => {
    const current = legacyAnalysis(generated(feedbackTask().task), []);
    expect(b2CanBatch(current)).toBe(false);
    const running = startDraft(current);
    if (!running.run) throw new Error("缺少本次改写的运行凭证。");
    const runId = running.run.id;
    const missing = result("尚未确认的候选稿。");
    Reflect.deleteProperty(missing, "needsHuman");
    const rejected = result();
    Reflect.set(rejected, "draft", null);
    const blank = result();
    Reflect.set(blank, "draft", "  ");
    for (const invalid of [missing, rejected, blank, { ...result(), canDeliver: true }, { ...result(), analysis: current.analysis }, { ...result(), questions: [] }]) {
      expect(/** 只允许完整且有效的提交结构。 */ (): B2Task =>
        finishB2Run("owner", running.id, runId, invalid)).toThrow(ZodError);
      expect(getB2Task("owner", running.id)).toEqual(running);
    }
  });

it("正文相同的交付稿仍更新核实标记与任务版本，新稿不能静默解除核实要求，保留本地风险判断",
  /** 使用同一正文连续交付，检查旧分析、说明、批量资格和版本互不混淆。 */
  (): void => {
    const legacy = legacyAnalysis(generated(feedbackTask().task), ["等候原因是什么？"]);
    expect(b2CanBatch(legacy)).toBe(false);
    const first = startDraft(legacy);
    if (!first.run) throw new Error("缺少首次运行。");
    const message = "请向当班同事核对等候时长。";
    const flagged = finishB2Run("owner", first.id, first.run.id,
      b2DeliverySchema.parse({ draft: first.draft, needsHuman: true, message }));
    expect(flagged.analysis).toEqual({ summary: "", topics: [], usedSources: [], missingFacts: [], suggestedActions: [], needsHuman: true });
    expect(flagged).toMatchObject({
      draft: legacy.draft, draftVersion: legacy.draftVersion, revision: first.revision + 1, questions: [], replyNote: message,
      generatedDraft: { revision: first.revision + 1, draftVersion: legacy.draftVersion, fields: [] },
      messages: [{ role: "assistant", kind: "message", content: message }],
    });
    expect(flagged).not.toHaveProperty("needsHuman");
    expect(b2CanBatch(flagged)).toBe(false);
    const second = startDraft(flagged);
    if (!second.run) throw new Error("缺少重新交付的运行。");
    const ready = finishB2Run("owner", second.id, second.run.id, result(second.draft));
    expect(ready).toMatchObject({
      draftVersion: legacy.draftVersion, revision: second.revision + 1, questions: [], analysis: { needsHuman: true }, replyNote: "", messages: flagged.messages,
      generatedDraft: { revision: second.revision + 1, draftVersion: legacy.draftVersion, fields: [] },
    });
    expect(b2CanBatch(ready)).toBe(false);
    const next = startDraft(ready);
    if (!next.run) throw new Error("缺少新一轮运行。");
    const commitment = finishB2Run("owner", next.id, next.run.id, result("我们保证不会再让您久等。"));
    expect(commitment.analysis?.needsHuman).toBe(true);
    expect(b2CanBatch(commitment)).toBe(false);
  });

it("首轮草稿无需确认即可复制和登记人工回复，两者均不会自动解决问题", /** 复制不影响已交付稿的资格。 */ (): void => {
  let { task } = feedbackTask();
  task = generated(task);
  task = patchB2Task("owner", task.id, { action: "copied", revision: task.revision, draftVersion: task.draftVersion });
  expect(task.copiedAt).not.toBeNull();
  expect(task.approvedVersion).toBeNull();
  expect(task.copiedDraftVersion).toBe(task.draftVersion);
  expect(task.generatedDraft).toEqual({ revision: task.revision, draftVersion: task.draftVersion, fields: [] });
  expect(b2CanBatch(getB2Task("owner", task.id))).toBe(true);
  expect(task.manuallyRepliedAt).toBeNull();
  expect(task.handlingStatus).toBe("pending");
  task = patchB2Task("owner", task.id, { action: "mark_replied", revision: task.revision, draftVersion: task.draftVersion });
  expect(task.manuallyRepliedAt).not.toBeNull();
  expect(task.handlingStatus).toBe("pending");
  expect(() => patchB2Task("owner", task.id, { action: "set_handling", revision: task.revision, handlingStatus: "resolved", handlingNote: "" })).toThrow(/处理结果/);
  task = patchB2Task("owner", task.id, { action: "set_handling", revision: task.revision, handlingStatus: "resolved", handlingNote: "店长已核实并电话回访，顾客接受处理。" });
  expect(task.handlingStatus).toBe("resolved");
});

it("修改正文或关键事实都会取消旧确认，旧窗口版本不能覆盖新稿", () => {
  let { task } = feedbackTask();
  task = generated(task);
  task = legacyConfirmed(task);
  const old = task;
  task = patchB2Task("owner", task.id, { action: "save_draft", revision: task.revision, draft: "商家自己编辑的新稿。" });
  expect(task.approvedVersion).toBeNull();
  expect(task.draftVersion).toBe(old.draftVersion + 1);
  expect(() => patchB2Task("owner", task.id, { action: "save_draft", revision: old.revision, draft: "旧窗口" })).toThrow(/已有更新/);
  task = legacyConfirmed(task);
  task = patchB2Task("owner", task.id, { action: "save_facts", revision: task.revision, facts: { verifiedFacts: "顾客已离店", authorizedActions: "", completedActions: "" } });
  expect(task.approvedVersion).toBeNull();
  expect(task.analysis).toBeNull();
});

it("编辑、事实和处理记录变更分别撤销生成依据，处理中不恢复批量资格",
  /** 将改稿手动改回旧正文也不能继承生成记录。事实和处理记录不改正文版本，仍须重新交付。 */
  (): void => {
    const first = generated(feedbackTask().task);
    const { id, draft } = first;
    expect(patchB2Task("owner", id, { action: "save_draft", revision: first.revision, draft })).toEqual(first);
    const edited = patchB2Task("owner", id, { action: "save_draft", revision: first.revision, draft: "谢谢您的耐心。" });
    expect(edited.generatedDraft).toBeNull();
    const restored = patchB2Task("owner", id, { action: "save_draft", revision: edited.revision, draft });
    expect(restored.generatedDraft).toBeNull();
    expect(b2BatchState(restored.review, restored)).toBe("single");
    const facts = { ...first.facts, verifiedFacts: "顾客已经离店。" };
    let ready = generated(restored);
    for (const change of [
      { action: "save_facts", facts },
      { action: "save_facts", facts: { ...facts, completedActions: "已向顾客说明情况。" } },
      { action: "set_handling", handlingStatus: "in_progress", handlingNote: "" },
      { action: "set_handling", handlingStatus: "in_progress", handlingNote: "当班负责人已接手。" },
    ]) {
      expect(ready.generatedDraft).toEqual({ revision: ready.revision, draftVersion: ready.draftVersion, fields: [] });
      const changed = patchB2Task("owner", id, { ...change, revision: ready.revision });
      expect(changed).toMatchObject({ draft, draftVersion: restored.draftVersion, generatedDraft: null });
      expect(b2BatchState(changed.review, changed)).toBe(change.action === "set_handling" ? "blocked" : "single");
      expect(/** 即使商家使用最新任务版本也不可用旧稿批量决定。 */ (): B2Task[] =>
        reviewB2Tasks("owner", decision([changed], "adopt", "batch")),
      ).toThrow(expect.objectContaining({ status: 409 }));
      ready = generated(changed);
      expect(ready.draftVersion).toBe(restored.draftVersion);
      expect(patchB2Task("owner", id, { ...change, revision: ready.revision })).toEqual(ready);
      expect(b2CanBatch(ready)).toBe(change.action !== "set_handling");
    }
  },
);

it("仅写作偏好变化撤销普通稿的生成版本，历史字段与自动范围不影响当前稿",
  /** 仅有当版生成记录的稿件也要进入偏好变更事务，旧授权字段独立于模型依据。 */
  (): void => {
    const first = generated(feedbackTask().task);
    const { id, shopId } = first;
    const saved = patchB2Task("owner", id, {
      action: "save_facts", revision: first.revision, facts: { ...first.facts, authorizedActions: "旧授权" },
    });
    expect(saved.generatedDraft).toEqual({ revision: saved.revision, draftVersion: first.draftVersion, fields: [] });
    const settings = saveB2Preferences("owner", {
      shopId, version: 0, autoDraft: false, voice: "", examples: [], policy: "旧规则", contact: "旧接待台",
    });
    expect(getB2Task("owner", id)).toEqual(saved);
    const voice = saveB2Preferences("owner", { ...settings, shopId, voice: "简短自然" });
    const invalidated = getB2Task("owner", id);
    expect(invalidated).toMatchObject({ generatedDraft: null, draft: first.draft, draftVersion: first.draftVersion });
    expect(invalidated.revision).toBeGreaterThan(saved.revision);
    const regenerated = generated(invalidated);
    expect(b2CanBatch(regenerated)).toBe(true);
    saveB2Preferences("owner", { ...voice, shopId, examples: ["您吃得开心就好！"] });
    const changed = getB2Task("owner", id);
    expect(changed.generatedDraft).toBeNull();
    expect(b2BatchState(changed.review, changed)).toBe("single");
  },
);

it("存量审校记录仅在原版本有效，生成记录失效后不能回退到旧字段",
  /** 用真实库模拟升级前已交付的稿件。读取时兼容旧记录，商家操作写回时仅保留当版生成字段。 */
  (): void => {
    const { task, store } = feedbackTask();
    const current = generated(task);
    const expired = generated(anotherTask(store));
    const revoked = generated(anotherTask(store));
    const untouched = generated(anotherTask(store));
    withShopDb(/** 缺少新字段才表示尚未升级。显式撤销比遗留的旧记录优先。 */ (db: DatabaseSync): void => {
      const restore = db.prepare(`UPDATE b2_reply_tasks SET payload=json_remove(
        json_set(payload,'$.reviewedDraft',json_extract(payload,'$.generatedDraft')),'$.generatedDraft') WHERE id=?`);
      for (const row of [current, expired, revoked, untouched]) restore.run(row.id);
      db.prepare("UPDATE b2_reply_tasks SET payload=json_set(payload,'$.revision',?) WHERE id=?")
        .run(expired.revision + 1, expired.id);
      db.prepare("UPDATE b2_reply_tasks SET payload=json_set(payload,'$.generatedDraft',NULL) WHERE id=?").run(revoked.id);
    });
    expect(b2CanBatch(getB2Task("owner", expired.id))).toBe(false);
    expect(b2CanBatch(getB2Task("owner", revoked.id))).toBe(false);
    expect(getB2Task("owner", current.id)).toEqual(current);
    const [adopted] = reviewB2Tasks("owner", decision([current], "adopt", "batch"));
    expect(adopted.decision?.draft).toBe(current.draft);
    withShopDb(/** 直接核对持久化契约，旧客户端不能把新字段误认作独立审校。 */ (db: DatabaseSync): void => {
      const record = db.prepare(`SELECT json_type(payload,'$.reviewedDraft') AS legacy,
        json_extract(payload,'$.generatedDraft.revision') AS revision FROM b2_reply_tasks WHERE id=?`).get(current.id);
      expect(record).toEqual({ legacy: null, revision: adopted.revision });
    });
    saveB2Preferences("owner", { shopId: task.shopId, version: 0, voice: "轻松", examples: [] });
    expect(getB2Task("owner", untouched.id)).toMatchObject({ generatedDraft: null, draft: untouched.draft });
    expect(getB2Task("owner", current.id)).toMatchObject({ generatedDraft: null, decision: adopted.decision });
  },
);

it("旧确认或错版生成记录不能赋予批量资格，旧稿可逐条采用且可撤销决定",
  /** 以真实 SQLite 记录模拟缺少凭证和仅正文版本错位两种存量。 */
  (): void => {
    const { task, store } = feedbackTask();
    const valid = generated(task);
    const legacy = legacyConfirmed(generated(anotherTask(store)));
    const previous = generated(anotherTask(store));
    withShopDb(/** 保持任务版本匹配，正文版本单独失效也不能放行。 */ (db: DatabaseSync): void => {
      db.prepare(`UPDATE b2_reply_tasks SET payload=json_set(payload,'$.draft','旧版本保存的手写稿。',
        '$.draftVersion',?) WHERE id=?`).run(previous.draftVersion + 1, previous.id);
    });
    const stale = getB2Task("owner", previous.id);
    for (const pending of [legacy, stale]) {
      expect(b2TaskRisk(pending)).toBeNull();
      expect(b2BatchState(pending.review, pending)).toBe("single");
      expect(b2CanBatch(pending)).toBe(false);
      for (const action of ["adopt", "skip"] as const) {
        expect(/** 第二条缺少本版生成依据，首条的写入也必须回滚。 */ (): B2Task[] =>
          reviewB2Tasks("owner", decision([valid, pending], action, "batch")),
        ).toThrow(expect.objectContaining({ status: 409 }));
        expect(getB2Task("owner", valid.id)).toEqual(valid);
        expect(getB2Task("owner", pending.id)).toEqual(pending);
      }
    }
    const [adopted] = reviewB2Tasks("owner", decision([legacy], "adopt"));
    expect(adopted.decision?.draft).toBe(legacy.draft);
    const [reopened] = reviewB2Tasks("owner", decision([adopted], "reopen", "batch"));
    expect(reopened).toMatchObject({ draft: legacy.draft, decision: null, approvedVersion: legacy.draftVersion });
    expect(b2CanBatch(reopened)).toBe(false);
  },
);

it("生成凭证缺少配置组、含越权字段或结构损坏时，保留原稿并拒绝批量决定",
  /** 两个版本都匹配时也必须验证持久化凭证，不能把损坏的配置组默认为未使用资料。 */
  (): void => {
    const { id, revision, draftVersion, draft } = generated(feedbackTask().task);
    const versions = { revision, draftVersion };
    for (const invalid of [
      versions, { ...versions, fields: "hours" }, { ...versions, fields: ["contact"] },
      { ...versions, fields: [], unexpected: true },
    ]) {
      withShopDb(/** 替换库内凭证，任务和正文保持有效。 */ (db: DatabaseSync): void => {
        db.prepare("UPDATE b2_reply_tasks SET payload=json_set(payload,'$.generatedDraft',json(?)) WHERE id=?")
          .run(JSON.stringify(invalid), id);
      });
      const loaded = getB2Task("owner", id);
      expect(loaded).toMatchObject({ ...versions, draft });
      expect(loaded.generatedDraft ?? null).toBeNull();
      expect(b2BatchState(loaded.review, loaded)).toBe("single");
      expect(/** 批量事务不能接纳无效凭证。 */ (): B2Task[] =>
        reviewB2Tasks("owner", decision([loaded], "adopt", "batch")),
      ).toThrow(expect.objectContaining({ status: 409 }));
    }
  },
);

it("旧写入端只修改事实并保留未知凭证，复制或撤销后仍不能批量决定",
  /** 正文版本保持不变。新写入者不能把旧凭证重新绑定到当前任务版本。 */
  (): void => {
    const regenerated = generated(feedbackTask().task);
    const { id, revision, draftVersion, draft } = regenerated;
    expect(b2CanBatch(getB2Task("owner", id))).toBe(true);
    const fact = "双方对预订记录的说法不一致。";
    withShopDb(/** 旧端不了解生成字段，只修改事实与任务版本。 */ (db: DatabaseSync): void => {
      db.prepare(`UPDATE b2_reply_tasks SET payload=json_set(payload,'$.facts.verifiedFacts',?,'$.revision',?)
        WHERE id=?`).run(fact, revision + 1, id);
    });
    const stale = getB2Task("owner", id);
    expect(stale).toMatchObject({ revision: revision + 1, draftVersion, draft, facts: { verifiedFacts: fact } });
    expect(b2BatchState(stale.review, stale)).toBe("single");
    patchB2Task("owner", id, { action: "copied", revision: stale.revision, draftVersion });
    const copied = getB2Task("owner", id);
    expect(copied.copiedDraftVersion).toBe(draftVersion);
    expect(b2CanBatch(copied)).toBe(false);
    const [accepted] = reviewB2Tasks("owner", decision([copied], "adopt"));
    reviewB2Tasks("owner", decision([accepted], "reopen", "batch"));
    const restored = getB2Task("owner", id);
    expect(restored).toMatchObject({ decision: null, draft, draftVersion });
    expect(b2BatchState(restored.review, restored)).toBe("single");
    expect(/** 凭最新任务版本请求也不具备批量资格。 */ (): B2Task[] =>
      reviewB2Tasks("owner", decision([restored], "adopt", "batch")),
    ).toThrow(expect.objectContaining({ status: 409 }));
    const refreshed = generated(restored);
    expect(refreshed.draftVersion).toBe(draftVersion);
    expect(b2CanBatch(refreshed)).toBe(true);
  },
);

it("并发生成互斥，人工编辑期间迟到的模型结果不会覆盖最新文字", /** 通过真实编辑撤销手动租约。 */ (): void => {
  const { task } = feedbackTask();
  const running = beginB2Run("owner", task.id, { action: "revise", revision: task.revision, message: "起草" });
  expect(getB2Task("owner", task.id).messages[0].content).toBe("起草");
  expect(/** 持有效版本也不能重复启动。 */ (): B2Task => startDraft(running)).toThrow(/正在生成/);
  const edited = patchB2Task("owner", task.id, { action: "save_draft", revision: running.revision, draft: "我已人工处理，不用继续生成。" });
  expect(edited.run).toBeNull();
  expect(edited.request).toBeNull();
  expect(/** 迟到结果丧失写入权。 */ (): B2Task => finishB2Run("owner", task.id, running.run!.id, result("迟到的草稿"))).toThrow(/未覆盖/);
  expect(failB2Run("owner", task.id, running.run!.id, "旧请求错误").draft).toBe(edited.draft);
  expect(getB2Task("owner", task.id).messages).toHaveLength(1);
});

it("运行租约过期后恢复，原输入保留且旧结果不能抢占新一轮生成", /** 模拟进程重启后重取已保存的逻辑请求。 */ (): void => {
  const { task } = feedbackTask();
  const running = beginB2Run("owner", task.id, { action: "revise", revision: task.revision, message: "起草回复" });
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + B2_RUN_LEASE_MS + 1000);
  const recovered = getB2Task("owner", task.id);
  expect(recovered.run).toBeNull();
  expect(recovered.runError).toMatch(/保留/);
  expect(recovered.messages[0].content).toBe("起草回复");
  if (!recovered.request) throw new Error("过期的手动请求未保留。");
  const retried = beginB2Run("owner", task.id, { action: "retry", revision: recovered.revision, requestId: recovered.request.id });
  expect(retried.request).toEqual(running.request);
  expect(retried.messages).toEqual(recovered.messages);
  expect(retried.run?.id).not.toBe(running.run?.id);
  expect(/** 重试复用输入但不继承写入权。 */ (): B2Task => finishB2Run("owner", task.id, running.run!.id, result())).toThrow(/未覆盖/);
  expect(finishB2Run("owner", task.id, retried.run!.id, result()).draftVersion).toBe(1);
});

it("模型失败保留已有草稿与本轮补充，新指令取代旧请求后交付完整回复", /** 一次失败后允许提出不同要求。 */ (): void => {
  let { task } = feedbackTask();
  task = generated(task);
  const draft = task.draft;
  let running = beginB2Run("owner", task.id, { action: "revise", revision: task.revision, message: "说得自然一些" });
  task = failB2Run("owner", task.id, running.run!.id, "服务暂时不可用，请重试。");
  expect(task.draft).toBe(draft);
  expect(task.generatedDraft ?? null).toBeNull();
  expect(task.messages.at(-2)?.content).toBe("说得自然一些");
  expect(task.messages.at(-1)?.kind).toBe("error");
  running = beginB2Run("owner", task.id, { action: "revise", revision: task.revision, message: "短一点，直接回应等待。" });
  expect(running.request?.id).not.toBe(task.request?.id);
  const revised = "结账让你等了这么久，不好意思，耽误你时间了。";
  task = finishB2Run("owner", task.id, running.run!.id, result(revised));
  expect(task.draft).toBe(revised);
  expect(task.generatedDraft).toEqual({ revision: task.revision, draftVersion: task.draftVersion, fields: [] });
  expect(task.approvedVersion).toBeNull();
  expect(task.analysis).toBeNull();
  expect(task.replyNote).toBe("");
  expect(task.questions).toEqual([]);
  expect(task.messages.at(-1)?.role).toBe("user");
  expect(task.request).toBeNull();
});

it("补充事实后取消改写保留原稿，迟到的生成结果不能恢复批量资格",
  /** 取消清除错误和运行，正文重新就绪也必须等待新一轮生成。 */
  (): void => {
    const ready = generated(feedbackTask().task);
    const running = beginB2Run("owner", ready.id, {
      action: "revise", revision: ready.revision, message: "顾客说已经订过座，登记记录里没查到。",
    });
    if (!running.run) throw new Error("未取得改写凭证。");
    const { id: runId } = running.run;
    const stopped = patchB2Task("owner", ready.id, { action: "cancel_run", revision: running.revision });
    expect(stopped).toMatchObject({ draft: ready.draft, draftVersion: ready.draftVersion });
    expect(stopped.generatedDraft ?? null).toBeNull();
    expect(b2BatchState(stopped.review, stopped)).toBe("single");
    expect(/** 原执行即使交付相同正文也已失效。 */ (): B2Task =>
      finishB2Run("owner", ready.id, runId, result(ready.draft)),
    ).toThrow(/未覆盖/);
    expect(getB2Task("owner", ready.id)).toEqual(stopped);
  },
);

it("跨任务、跨经营者及损坏的消息引用不能重试，也不能降级为普通起草",
  /** 在真实执行期间替换消息引用，覆盖授权轮询、提交和旧失败恢复。 */
  (): void => {
    const { store, task } = feedbackTask();
    const first = beginB2Run("owner", task.id, { action: "revise", revision: task.revision, message: "回应口味。" });
    if (!first.run || !first.request || !("messageId" in first.request)) throw new Error("缺少首次请求及原话。");
    const failed = failB2Run("owner", task.id, first.run.id, "未生成");
    const retry = { action: "retry", revision: failed.revision, requestId: first.request.id };
    expect(/** 即使持有请求编号也必须核对归属。 */ (): B2Task => beginB2Run("other", task.id, retry)).toThrow(/找不到/);
    const other = anotherTask(store);
    const second = beginB2Run("owner", other.id, { action: "revise", revision: other.revision, message: "回应等待。" });
    if (!second.run || !second.request) throw new Error("缺少另一条评价的请求。");
    const { id: runId } = second.run;
    const context = getB2GenerationContext("owner", second);
    const wrongMessageId = first.request.messageId;
    withShopDb(/** 模拟存储损坏，消息编号来自同店另一任务。 */ (db: DatabaseSync): void => {
      db.prepare("UPDATE b2_reply_tasks SET payload=json_set(payload,'$.request.messageId',?) WHERE id=?")
        .run(wrongMessageId, other.id);
    });
    expect(context.isActive()).toBe(false);
    expect(/** 即使取得旧上下文也不能提交。 */ (): B2Task => finishB2Run("owner", other.id, runId, result())).toThrow(/未覆盖/);
    const invalid = failB2Run("owner", other.id, runId, "未生成");
    expect(invalid.request).toBeNull();
    expect(/** 损坏的消息引用不能回退到最后一条用户消息。 */ (): B2Task => beginB2Run("owner", other.id,
      { action: "retry", revision: invalid.revision, requestId: second.request?.id })).toThrow(/失效/);
    expect(/** 同店另一任务的请求也不能复用。 */ (): B2Task => beginB2Run("owner", task.id,
      { ...retry, requestId: second.request?.id })).toThrow(/失效/);
    expect(getB2Task("owner", task.id)).toEqual(failed);
  });

it("失败后修改资料、处理进展、审核或登记均撤销快捷要求，复制保留原请求",
  /** 连续在同一草稿上产生失败，确保旧请求不会随新版本复活。 */
  (): void => {
    /** 通过真实快捷入口生成可重试失败，不追加按钮文字。 */
    function failedRevision(input: B2Task): B2Task {
      const current = beginB2Run("owner", input.id, { action: "revise", revision: input.revision, shortcut: "rephrase" });
      if (!current.run) throw new Error("未取得运行凭证。");
      expect(current.messages).toEqual(input.messages);
      return failB2Run("owner", input.id, current.run.id, "模型未交付。");
    }
    const { task } = feedbackTask();
    const first = failedRevision(generated(task));
    expect(first.request?.action).toBe("revise");
    const copied = patchB2Task("owner", task.id, { action: "copied", revision: first.revision, draftVersion: first.draftVersion });
    expect(copied.request).toEqual(first.request);
    const changed = patchB2Task("owner", task.id, { action: "save_facts", revision: copied.revision,
      facts: { ...copied.facts, verifiedFacts: "已确认到店时间。" } });
    expect(changed.request).toBeNull();
    const second = failedRevision(changed);
    expect(/** 新失败不能激活第一次的快捷要求。 */ (): B2Task => beginB2Run("owner", task.id,
      { action: "retry", requestId: first.request?.id, revision: second.revision })).toThrow(/失效/);
    const noted = patchB2Task("owner", task.id, { action: "set_handling", revision: second.revision,
      handlingStatus: "in_progress", handlingNote: "正在联系当班同事。" });
    expect(noted.request).toBeNull();
    const [accepted] = reviewB2Tasks("owner", decision([failedRevision(noted)], "adopt"));
    expect(accepted.request).toBeNull();
    const [reopened] = reviewB2Tasks("owner", decision([accepted], "reopen"));
    const third = failedRevision(reopened);
    const replied = patchB2Task("owner", task.id, { action: "mark_replied", revision: third.revision, draftVersion: third.draftVersion });
    expect(replied.request).toBeNull();
    expect(failedRevision(replied)).toMatchObject({ request: null, repliedDraft: replied.draft, runError: "模型未交付。" });
  });

it("接近讨论上限时优先保留商家输入，错误和说明不超限",
  /** 通过已有长对话验证最后一个位置以及之后的拒绝边界。 */
  (): void => {
    const { store, task } = feedbackTask();
    const messages = Array.from({ length: 159 }, /** 模拟旧版任务的说明。 */ (): B2Message => ({
      id: randomUUID(), role: "assistant", kind: "message", content: "此前的回复说明。", createdAt: task.createdAt,
    }));
    for (const entry of [task, anotherTask(store)]) {
      withShopDb(/** 仅替换历史，不覆盖当前任务版本。 */ (db: DatabaseSync): void => {
        db.prepare("UPDATE b2_reply_tasks SET payload=json_set(payload,'$.messages',json(?)) WHERE id=?")
          .run(JSON.stringify(messages), entry.id);
      });
      const current = beginB2Run("owner", entry.id, { action: "revise", revision: entry.revision, message: "最后一句原话" });
      if (!current.run) throw new Error("未取得本次运行。");
      const saved = entry.id === task.id
        ? finishB2Run("owner", entry.id, current.run.id, b2DeliverySchema.parse({ ...result(), message: "可向当班同事确认等候原因。" }))
        : failB2Run("owner", entry.id, current.run.id, "本次未生成。");
      expect(saved.messages).toHaveLength(160);
      expect(saved.messages.at(-1)).toMatchObject({ source: "merchant", content: "最后一句原话" });
      expect(saved.request).toBeNull();
      expect(saved.runError || saved.replyNote).toBeTruthy();
      expect(/** 满额后不能发起新请求。 */ (): B2Task => startDraft(saved)).toThrow(/讨论已较长/);
    }
  });

it("语气和样例标志随起草加载，按需读取先取商家样例再补同店已确认回复", /** 从真实任务核对两类口吻样例。 */ (): void => {
  const initial = feedbackTask();
  const store = initial.store;
  let task = initial.task;
  expect(getB2Workspace("owner", store.merchant.id).preferences.version).toBe(0);
  const input = { shopId: store.merchant.id, version: 0, voice: "简短自然", policy: "先核查再处理", contact: "门店前台", examples: ["谢谢你喜欢我们的菜。"] };
  expect(saveB2Preferences("owner", input).version).toBe(1);
  expect(/** 拒绝过期偏好版本。 */ (): void => { saveB2Preferences("owner", input); }).toThrow(/已更新/);
  task = generated(getB2Task("owner", task.id));
  const otherId = randomUUID();
  recordVisit(store.cards[0].cardId, otherId, { score: 2, text: "店里有点吵。", itemId: null, tagIds: [] });
  const another = startDraft(createB2Task("owner", { shopId: store.merchant.id, mode: "feedback", feedbackId: otherId }));
  const context = getB2GenerationContext("owner", another);
  expect(context.materials).toMatchObject({ voice: "简短自然", hasMerchantExamples: true });
  expect(JSON.stringify(context.materials)).not.toContain(input.examples[0]);
  expect(context.findRelatedFeedback).toBeUndefined();
  const sample = { source: "merchant", text: input.examples[0] };
  expect(context.readExamples({ limit: 4 })).toEqual([sample]);
  task = legacyConfirmed(task);
  expect(context.readExamples({ limit: 1 })).toEqual([sample]);
  expect(context.readExamples({ limit: 4 })).toEqual([sample, { source: "approved", text: task.draft }]);
  const voiceOnly = saveB2Preferences("owner", {
    shopId: store.merchant.id, version: 1, voice: "像店主本人说话", examples: [],
  });
  expect(voiceOnly).toMatchObject({ voice: "像店主本人说话", policy: input.policy, contact: input.contact, version: 2 });
  expect(/** 已撤权的读取函数不能取新设置。 */ (): void => { context.readExamples({ limit: 4 }); }).toThrow(/更新/);
});

it("只查选定的门店资料，配置更新后仅已使用的字段或项目变化使本轮依据失效",
  /** 两个任务分别取营业时间与匹配项目，验证查询、授权轮询和提交使用相同的资料范围。 */
  (): void => {
    const { store, task } = feedbackTask();
    const { shopId } = task;
    const items = Array.from({ length: 14 },
      /** 构造超过单次上限的可匹配清单。 */
      (_entry: unknown, index: number): ShopConfig["items"][number] => ({
        id: randomUUID(), merchantId: shopId, name: "冷饮" + index, description: index === 0 ? "Tea 无糖" : "含糖", type: "custom",
      }));
    const saved = saveShop("owner", shopId, { ...store, items, merchant: { ...store.merchant, businessHours: "10:00 开门" } });
    const hours = getB2GenerationContext("owner", startDraft(task));
    const drinks = getB2GenerationContext("owner", startDraft(anotherTask(saved)));
    const listing = getB2GenerationContext("owner", startDraft(anotherTask(saved)));
    expect(hours.readStore({ fields: ["hours"] })).toEqual({ hours: "10:00 开门" });
    expect(drinks.readStore({ fields: ["items"], terms: ["tea"] })).toEqual({
      items: [{ name: "冷饮0", description: "Tea 无糖" }], hasMoreItems: false,
    });
    expect(listing.readStore({ fields: ["items"] }).items).toHaveLength(12);
    expect(listing.readStore({ fields: ["items"], terms: ["%"] })).toEqual({ items: [], hasMoreItems: false });
    expect(listing.readStore({ fields: ["profile"] })).toEqual({ profile: {
      name: store.merchant.name, category: store.merchant.categoryLabel, address: "", description: "",
    } });
    const edited = saveShop("owner", shopId, {
      ...saved, merchant: { ...saved.merchant, description: "新介绍" },
      items: [items[0], { ...items[1], description: "其他项目更新" }],
    });
    expect(hours.isActive()).toBe(true);
    expect(drinks.isActive()).toBe(true);
    expect(listing.isActive()).toBe(false);
    expect(/** 失效后也不能换工具读取新资料。 */ (): void => { listing.readExamples({ limit: 2 }); }).toThrow(/更新/);
    saveShop("owner", shopId, { ...edited, items: [] });
    expect(drinks.isActive()).toBe(false);
    expect(/** 同一查询现在无匹配时先前结果失效。 */ (): void => { drinks.readStore({ fields: ["hours"] }); }).toThrow(/更新/);
    expect(finishB2Run("owner", task.id, hours.runId, result(), hours.verifyStore).draft).toBe(result().draft);
  });

it("仅本轮店内原话有权查询有限片段，其他任务、旧指令和失去归属的门店均不可读",
  /** 不依赖关键词取得权限，复核原评排除、短词上限、片段长度和归属变更。 */
  (): void => {
    const { store, task } = feedbackTask();
    anotherTask(store, "左".repeat(120) + "等了" + "右".repeat(120));
    anotherTask(shop("owner", "分店"), "分店也等了。");
    const running = beginB2Run("owner", task.id, { action: "revise", revision: task.revision, message: "用短句。" });
    const context = getB2GenerationContext("owner", running);
    const query = context.findRelatedFeedback;
    if (!query) throw new Error("应当开放商家主动补充的同店查询。");
    const { excerpts } = query({ terms: ["等了"], limit: 5 });
    expect(excerpts).toHaveLength(1);
    expect(excerpts[0].text).toContain("等了");
    expect(excerpts[0].text.length).toBeLessThanOrEqual(120);
    expect(excerpts[0].truncated).toBe(true);
    expect(/** 拒绝无条件检索。 */ (): void => { query({ terms: [], limit: 1 }); }).toThrow();
    const forged = { terms: ["等了"], limit: 1, shopId: randomUUID() };
    expect(/** 本轮永远不能替换店号。 */ (): void => { query(forged); }).toThrow();
    const delivered = finishB2Run("owner", task.id, context.runId, result(), context.verifyStore);
    const next = getB2GenerationContext("owner", startDraft(delivered));
    expect(next.materials.merchantConversation).not.toHaveProperty("history");
    expect(next.findRelatedFeedback).toBeUndefined();
    withShopDb(/** 模拟另一个进程变更门店所属经营者。 */ (db: DatabaseSync): void => {
      db.prepare("UPDATE shops SET owner=? WHERE id=?").run("new-owner", task.shopId);
    });
    expect(next.isActive()).toBe(false);
    expect(/** 新归属禁止旧连接继续用工具。 */ (): void => { next.readStore({ fields: ["profile"] }); }).toThrow(/更新/);
  });

it("仅修改旧政策或旧处置授权不撤销运行或队列，省略旧字段时保留原值",
  /** 分别核对偏好版本、任务版本和运行编号，确保保存操作不阻止当前稿交付。 */ (): void => {
    const { store, task } = feedbackTask();
    const running = startDraft(task);
    if (!running.run) throw new Error("缺少手动运行。");
    const queued = anotherTask(store);
    const settings = { shopId: task.shopId, voice: "", examples: [] };
    const saved = saveB2Preferences("owner", { ...settings, version: 0, policy: "历史处置规则" });
    expect(saved.version).toBe(1);
    expect(saveB2Preferences("owner", { ...settings, version: saved.version })).toEqual(saved);
    expect(getB2Task("owner", task.id)).toEqual(running);
    expect(getB2Task("owner", queued.id)).toEqual(queued);
    const stillQueued = patchB2Task("owner", queued.id, {
      action: "save_facts", revision: queued.revision, facts: { ...queued.facts, authorizedActions: "旧政策说明" },
    });
    expect(stillQueued.automation).toEqual(queued.automation);

    const updated = patchB2Task("owner", task.id, {
      action: "save_facts", revision: running.revision, facts: { ...task.facts, authorizedActions: "历史授权" },
    });
    expect(updated).toMatchObject({ run: running.run, revision: running.revision + 1, facts: { authorizedActions: "历史授权" } });
    expect(patchB2Task("owner", task.id, {
      action: "save_facts", revision: updated.revision, facts: { verifiedFacts: "", completedActions: "" },
    })).toEqual(updated);
    const delivered = finishB2Run("owner", task.id, running.run.id, result());
    expect(delivered.facts.authorizedActions).toBe("历史授权");
    expect(delivered.draft).toBe(result().draft);
  });

it("旧字段更新不改变已采用快照、核实要求和旧确认样例，实际处理变更才撤销在途稿",
  /** 用旧版补问模拟尚需核实的已确认稿，检查同店下一次起草实际能读取的历史。 */ (): void => {
    const { store, task } = feedbackTask();
    const draft = legacyAnalysis(generated(task), ["顾客何时离店？"]);
    const [accepted] = reviewB2Tasks("owner", decision([legacyConfirmed(draft)], "adopt"));
    saveB2Preferences("owner", { shopId: task.shopId, version: 0, voice: "", examples: [], policy: "旧规则", contact: "原接待台" });
    const updated = patchB2Task("owner", task.id, {
      action: "save_facts", revision: accepted.revision, facts: { ...task.facts, authorizedActions: "旧授权" },
    });
    expect(updated).toMatchObject({
      decision: accepted.decision, questions: draft.questions, analysis: draft.analysis, approvedVersion: draft.draftVersion,
    });
    const sample = getB2GenerationContext("owner", startDraft(anotherTask(store)));
    expect(sample.readExamples({ limit: 4 })).toEqual([{ source: "approved", text: draft.draft }]);
    const writing = startDraft(updated);
    const changed = patchB2Task("owner", task.id, {
      action: "save_facts", revision: writing.revision, facts: { verifiedFacts: "", completedActions: "已向当事人致歉。" },
    });
    expect(changed).toMatchObject({
      run: null, decision: null, analysis: { needsHuman: true }, facts: { authorizedActions: "旧授权" },
    });
    const edited = patchB2Task("owner", task.id, { action: "save_draft", revision: changed.revision, draft: "谢谢你的提醒。" });
    expect(edited.analysis?.needsHuman).toBe(true);
  });

it("只更新存量联系渠道不撤销自动或平台任务，店内运行也不能读取该字段",
  /** 用同一家店的自动领取、自动排队和平台手动改写核对偏好保存与模型权限。 */ (): void => {
    const { store, task } = feedbackTask();
    const { shopId } = task;
    const first = claimB2Draft();
    if (!first) throw new Error("缺少自动运行。");
    const queued = anotherTask(store);
    const { feedbackId } = importB2Reviews("owner", shopId, [{ platform: "meituan", text: "有点吵。", score: null }]);
    const platform = startDraft(createB2Task("owner", { shopId, mode: "feedback", feedbackId }));
    const context = getB2GenerationContext("owner", first.task);
    const saved = saveB2Preferences("owner", { shopId, version: 0, examples: [], voice: "", contact: "一楼服务台" });
    expect(getB2Workspace("owner", shopId).preferences).toMatchObject({ version: saved.version, contact: "一楼服务台" });
    expect(getB2Task("owner", platform.id)).toEqual(platform);
    expect(getB2Task("owner", first.task.id)).toEqual(first.task);
    expect(getB2Task("owner", queued.id)).toEqual(queued);
    expect(context.isActive()).toBe(true);
    expect(context.findRelatedFeedback).toBeUndefined();
    expect(/** 夹带历史渠道时不能只返回其他公开项。 */ (): void => {
      context.readStore({ fields: ["hours", "contact"] });
    }).toThrow(/无法查询/);
    finishB2Run("owner", first.task.id, context.runId, result(), context.verifyStore);
    expect(claimB2Draft()?.task.id).toBe(queued.id);
  });

it("写作样例变更只撤销使用旧样例的运行，待领手动批次继续按最新设置执行",
  /** 第五条样例超过工具可取范围，变更可用样例才影响当前执行。 */ (): void => {
    const store = shop(), shopId = store.merchant.id;
    const settings = { shopId, voice: "", examples: ["你好。", "谢谢。", "多谢。", "辛苦了。"] };
    saveB2Preferences("owner", { ...settings, version: 0 });
    const items = [];
    for (const text of ["味道不错。", "坐着挺舒服。"]) {
      const feedbackId = randomUUID();
      recordVisit(store.cards[0].cardId, feedbackId, { score: 5, text, itemId: null, tagIds: [] });
      items.push({ feedbackId });
    }
    const { batchId } = applyB2Batch("owner", { shopId, action: "draft", items });
    const first = claimB2Draft();
    if (!batchId || !first) throw new Error("手动批次未开始。");
    const saved = saveB2Preferences("owner", { ...settings, version: 1, examples: [...settings.examples, "欢迎。"] });
    expect(saved.version).toBe(2);
    expect(getB2Task("owner", first.task.id)).toEqual(first.task);
    const examples = ["感谢你来。"];
    saveB2Preferences("owner", { ...settings, version: saved.version, examples, autoDraft: false });
    expect(getB2BatchProgress("owner", { shopId, batchId })).toMatchObject({ failed: 1, queued: 1, running: 0 });
    const next = claimB2Draft();
    if (!next) throw new Error("待领取的批次任务丢失。");
    expect(next.task.automation?.batchId).toBe(batchId);
    expect(getB2GenerationContext("owner", next.task).readExamples({ limit: 4 })).toEqual([{ source: "merchant", text: examples[0] }]);
  });

it("门店回复设置变更撤销旧批准并取消旧租约，迟到失败不能清除新一轮运行",
  /** 改动模型可用的语气和样例分别影响历史确认与在途运行。 */ (): void => {
    const confirmed = legacyConfirmed(generated(feedbackTask().task));
    const preference = { shopId: confirmed.shopId, voice: "简洁", examples: [] };
    saveB2Preferences("owner", { ...preference, version: 0 });
    const task = getB2Task("owner", confirmed.id);
    expect(task).toMatchObject({ draft: confirmed.draft, approvedVersion: null });
    const oldRun = startDraft(task).run;
    saveB2Preferences("owner", { ...preference, version: 1, examples: ["谢谢你的提醒。"] });
    const stopped = getB2Task("owner", task.id);
    expect(stopped.run).toBeNull();
    expect(stopped.runError).toMatch(/设置已更新/);
    const current = startDraft(stopped);
    if (!oldRun || !current.run) throw new Error("缺少起草运行。");
    expect(failB2Run("owner", task.id, oldRun.id, "旧模型失败").run?.id).toBe(current.run.id);
    expect(/** 无效租约即使返回生成的正文也不得覆盖。 */ (): B2Task =>
      finishB2Run("owner", task.id, oldRun.id, result())).toThrow(/未覆盖/);
    expect(finishB2Run("owner", task.id, current.run.id, result()).run).toBeNull();
  });

it("改写、资料和偏好更新保留真实回复快照，口吻样本不会错用后来编辑的新稿", /** 读取登记时的正文。 */ (): void => {
  const initial = feedbackTask();
  let task = generated(initial.task);
  const delivered = task.draft;
  task = patchB2Task("owner", task.id, { action: "copied", revision: task.revision, draftVersion: task.draftVersion });
  task = patchB2Task("owner", task.id, { action: "mark_replied", revision: task.revision, draftVersion: task.draftVersion });
  const recorded = { copiedAt: task.copiedAt, manuallyRepliedAt: task.manuallyRepliedAt, copiedDraftVersion: task.draftVersion, repliedDraftVersion: task.draftVersion };
  task = patchB2Task("owner", task.id, { action: "save_draft", revision: task.revision, draft: "后来编辑，尚未使用的新稿。" });
  task = patchB2Task("owner", task.id, { action: "save_facts", revision: task.revision, facts: { ...task.facts, verifiedFacts: "发生在午餐时段" } });
  saveB2Preferences("owner", { shopId: task.shopId, version: 0, voice: "随和自然", policy: "", contact: "", examples: [] });
  task = getB2Task("owner", task.id);
  expect(task).toMatchObject({ ...recorded, repliedDraft: delivered, draft: "后来编辑，尚未使用的新稿。" });
  const revised = startDraft(task);
  if (!revised.run) throw new Error("缺少改写运行。");
  const rewritten = finishB2Run("owner", task.id, revised.run.id, result("很抱歉中午让您久等了。", true));
  expect(rewritten).toMatchObject({ ...recorded, repliedDraft: delivered, draft: "很抱歉中午让您久等了。", analysis: { needsHuman: true } });
  const anotherId = randomUUID();
  recordVisit(initial.store.cards[0].cardId, anotherId, { score: 1, text: "结账等得有点久。", itemId: null, tagIds: [] });
  const another = createB2Task("owner", { shopId: task.shopId, mode: "feedback", feedbackId: anotherId });
  expect(getB2GenerationContext("owner", startDraft(another)).readExamples({ limit: 4 })).toEqual([{ source: "replied", text: delivered }]);
});

it("生成期间仍可记录已复制的旧稿，记录不取消运行也不误指向后来生成的版本", /** 复制独立于快捷改写租约。 */ (): void => {
  let { task } = feedbackTask();
  task = generated(task);
  const oldVersion = task.draftVersion;
  task = beginB2Run("owner", task.id, { action: "revise", revision: task.revision, shortcut: "shorten" });
  const runId = task.run!.id;
  task = patchB2Task("owner", task.id, { action: "save_draft", revision: task.revision, draft: task.draft });
  expect(task.run?.id).toBe(runId);
  const inputRevision = task.revision;
  task = patchB2Task("owner", task.id, { action: "copied", revision: inputRevision - 1, draftVersion: oldVersion });
  expect(task.revision).toBe(inputRevision);
  expect(task.run?.id).toBe(runId);
  task = finishB2Run("owner", task.id, runId, result("让你久等了，不好意思。"));
  expect(task.copiedDraftVersion).toBe(oldVersion);
  expect(task.draftVersion).toBe(oldVersion + 1);
  expect(task.copiedAt).not.toBeNull();
  expect(task.manuallyRepliedAt).toBeNull();
  expect(() => patchB2Task("owner", task.id, { action: "copied", revision: task.revision, draftVersion: oldVersion })).toThrow(/版本已更新/);
});

it("旧任务在编辑前补齐实际回复，缺失快照但版本不同的记录在后续写回时也不会误用新稿", /** 对照两种存量回复。 */ (): void => {
  const initial = feedbackTask();
  let task = generated(initial.task);
  task = patchB2Task("owner", task.id, { action: "mark_replied", revision: task.revision, draftVersion: task.draftVersion });
  const original = task;
  withShopDb(/** 旧版本仅保存实际回复的时间。 */ (db: DatabaseSync): void => {
    db.prepare(`UPDATE b2_reply_tasks SET payload=json_remove(payload,'$.generatedDraft',
      '$.copiedDraftVersion','$.repliedDraftVersion','$.repliedDraft') WHERE id=?`)
      .run(task.id);
  });
  const context = getB2GenerationContext("owner", startDraft(anotherTask(initial.store)));
  const sample = [{ source: "replied", text: original.draft }];
  expect(context.readExamples({ limit: 4 })).toEqual(sample);
  task = patchB2Task("owner", task.id, { action: "save_draft", revision: task.revision, draft: "之后修改的正文。" });
  expect(task.repliedDraft).toBe(original.draft);
  expect(task.repliedDraftVersion).toBe(original.draftVersion);
  expect(task.manuallyRepliedAt).toBe(original.manuallyRepliedAt);
  expect(task.review).toEqual(original.review);
  expect(context.readExamples({ limit: 4 })).toEqual(sample);

  withShopDb(/** 另一种存量异常只保留当时登记的版本，已无法取得旧正文。 */ (db: DatabaseSync): void => {
    db.prepare("UPDATE b2_reply_tasks SET payload=json_remove(payload,'$.repliedDraft') WHERE id=?").run(task.id);
  });
  expect(context.readExamples({ limit: 4 })).toEqual([]);
  const copied = patchB2Task("owner", task.id, { action: "copied", revision: task.revision, draftVersion: task.draftVersion });
  expect(copied).toMatchObject({ repliedDraft: "", repliedDraftVersion: original.draftVersion, draft: task.draft });
  expect(context.readExamples({ limit: 4 })).toEqual([]);
});

it("同店审核按正文快照落库，复制与处理进度不代替回复，撤销不能抹去真实回复",
  /** 核对采纳、跳过、实际回复与历史队列的独立语义。 */ (): void => {
    const { store, task } = feedbackTask();
    const draft = generated(task);
    const other = anotherTask(store);
    const [accepted] = reviewB2Tasks("owner", decision([draft], "adopt"));
    expect(b2Status(accepted)).toBe("adopted");
    expect(accepted).toMatchObject({
      decision: { kind: "adopt", at: expect.any(String), draftVersion: draft.draftVersion, draft: draft.draft },
      approvedVersion: null, copiedAt: null, manuallyRepliedAt: null, handlingStatus: "pending",
    });
    const checking = startDraft(other);
    expect(getB2GenerationContext("owner", checking).readExamples({ limit: 4 })).toEqual([]);
    const copied = patchB2Task("owner", draft.id,
      { action: "copied", revision: accepted.revision, draftVersion: draft.draftVersion });
    expect(copied.decision).toEqual(accepted.decision);
    const [reopened] = reviewB2Tasks("owner", decision([accepted], "reopen"));
    expect(reopened).toMatchObject({ decision: null, draft: draft.draft, copiedAt: copied.copiedAt });
    const stopped = patchB2Task("owner", checking.id, { action: "cancel_run", revision: checking.revision });
    const [skipped] = reviewB2Tasks("owner", decision([stopped], "skip"));
    expect(skipped).toMatchObject({ decision: { draft: "", draftVersion: 0, kind: "skip" }, automation: null });
    const replied = patchB2Task("owner", draft.id, {
      action: "mark_replied", revision: reopened.revision, draftVersion: draft.draftVersion,
    });
    expect(/** 已回复不允许撤销成待确认。 */ () => reviewB2Tasks("owner", decision([replied], "reopen"))).toThrow(/实际回复/);
    expect(getB2Workspace("owner", draft.shopId)).toMatchObject({ total: 0, pendingCount: 0, historyCount: 2 });
    expect(getB2Workspace("owner", draft.shopId, 1, "history")).toMatchObject({ total: 2, page: 1 });
    expect(getB2GenerationContext("owner", startDraft(skipped)).readExamples({ limit: 4 })).toEqual([{ source: "replied", text: draft.draft }]);
  });

it("审核与撤销整批原子执行，跨店、重复、版本已更新和需核实的项目都不能混入",
  /** 检验后端重新读取真实正文，不信任客户端选中状态。 */ (): void => {
    const { store, task } = feedbackTask();
    const first = generated(task);
    const second = generated(anotherTask(store));
    const sensitive = generated(anotherTask(store, "结账重复扣款了，请退款。"));
    const foreign = generated(anotherTask(shop("owner", "二店")));
    expect(/** 未授权账号不能审核。 */ () => reviewB2Tasks("other", decision([first], "adopt"))).toThrow(/找不到/);
    expect(/** 单条模式不能携带多项。 */ () => reviewB2Tasks("owner", decision([first, second], "skip"))).toThrow();
    expect(/** 去重不能由客户端代替。 */ () => reviewB2Tasks("owner", decision([first, first], "adopt", "batch"))).toThrow();
    expect(/** 跨店任务导致首项回滚。 */ () => reviewB2Tasks("owner",
      decision([first, foreign], "adopt", "batch"))).toThrow(/本店/);
    expect(/** 仅正文版本过期也拒绝。 */ () => reviewB2Tasks("owner",
      decision([first, { ...second, draftVersion: 0 }], "skip", "batch"))).toThrow(/已有更新/);
    for (const action of ["adopt", "skip"] as const) {
      expect(/** 需核实项目不得批量通过或跳过。 */ () => reviewB2Tasks("owner",
        decision([first, sensitive], action, "batch"))).toThrow(/单独核实/);
    }
    expect(getB2Task("owner", first.id)).toEqual(first);
    expect(reviewB2Tasks("owner", decision([sensitive], "adopt"))[0].decision?.kind).toBe("adopt");
    const batch = reviewB2Tasks("owner", decision([first, second], "skip", "batch"));
    expect(batch.map(/** 保留请求顺序。 */ (entry: B2Task): string => entry.id)).toEqual([first.id, second.id]);
    const staleUndo = decision([batch[0], second], "reopen", "batch");
    expect(/** 迟到撤销也必须整批回滚。 */ () => reviewB2Tasks("owner", staleUndo)).toThrow(/已有更新/);
    expect(getB2Task("owner", first.id).decision?.kind).toBe("skip");
    const undone = reviewB2Tasks("owner", decision(batch, "reopen", "batch"));
    expect(undone.every(/** 撤销不清空已有草稿。 */ (entry: B2Task): boolean => !entry.decision && !!entry.draft)).toBe(true);
    expect(reviewB2Tasks("owner", decision(undone, "adopt", "batch"))).toHaveLength(2);
  });

it("编辑和改写成功使旧决定失效，失败保留旧稿与决定",
  /** 不把改写中间态当成商家新决定。 */ (): void => {
    const { task } = feedbackTask();
    const [accepted] = reviewB2Tasks("owner", decision([generated(task)], "adopt"));
    const running = beginB2Run("owner", accepted.id, { action: "revise", revision: accepted.revision, shortcut: "shorten" });
    const failed = failB2Run("owner", task.id, running.run!.id, "改写失败");
    expect(failed.decision).toEqual(accepted.decision);
    expect(failed.request).toBeNull();
    expect(/** 不能重试已决定的回复。 */ (): B2Task => beginB2Run("owner", failed.id,
      { action: "retry", revision: failed.revision, requestId: running.request?.id })).toThrow(/失效/);
    const retry = beginB2Run("owner", accepted.id, { action: "revise", revision: failed.revision, shortcut: "shorten" });
    const newDraft = finishB2Run("owner", task.id, retry.run!.id, result("抱歉让您久等了。"));
    expect(newDraft.decision).toBeNull();
    const [skipped] = reviewB2Tasks("owner", decision([newDraft], "skip"));
    const edited = patchB2Task("owner", task.id, { action: "save_draft", revision: skipped.revision, draft: "耽误您时间了，很抱歉。" });
    expect(edited.decision).toBeNull();
    expect(getB2Workspace("owner").pendingCount).toBe(1);
  });

it("已排队任务由人工接管，自动运行过期不由读取回收，停止与偏好变更均防止迟到覆盖",
  /** 使用真实自动领取路径，确认不同来源使用同一个任务和原子租约。 */ (): void => {
    const { store, task } = feedbackTask();
    expect(task.automation).toMatchObject({ attempts: 0 });
    const claimed = claimB2Draft()!;
    expect(claimed.task.id).toBe(task.id);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + B2_RUN_LEASE_MS + 5000);
    const loaded = getB2Task("owner", task.id);
    expect(loaded.run?.id).toBe(claimed.runId);
    const [skipped] = reviewB2Tasks("owner", decision([loaded], "skip"));
    expect(skipped).toMatchObject({ run: null, automation: null });
    expect(/** 自动生成不可覆盖商家的最新选择。 */ () =>
      finishB2Run("owner", task.id, claimed.runId, result())).toThrow(/未覆盖/);
    const next = anotherTask(store);
    const stopped = patchB2Task("owner", next.id, { action: "cancel_run", revision: next.revision });
    expect(stopped.automation).toBeNull();
    const queued = anotherTask(store);
    const changed = saveB2Preferences("owner", { shopId: task.shopId, voice: "", examples: [], version: 0, autoDraft: false });
    expect(changed.autoDraft).toBe(false);
    expect(getB2Task("owner", queued.id).automation).toBeNull();
    expect(anotherTask(store).automation).toBeNull();
    const oldClient = saveB2Preferences("owner", { shopId: task.shopId, voice: "简洁", examples: [], version: 1 });
    expect(oldClient.autoDraft).toBe(false);
    saveB2Preferences("owner", { ...oldClient, shopId: task.shopId, autoDraft: true });
    expect(claimB2Draft()).toBeNull();
    expect(anotherTask(store).automation).not.toBeNull();
  });

it("同店低分反馈先关联任务再分页，超过 200 条的旧任务、无任务反馈与历史决定均可准确定位",
  /** 固定同一毫秒提交，检验翻页排序、历史分流及模型上下文的读取上限。 */ (): void => {
    vi.useFakeTimers();
    const { store, task } = feedbackTask();
    const original = generated(task);
    for (let index = 1; index <= 200; index++) anotherTask(store, "排队时间过长 " + index);
    const id = store.merchant.id;
    const page = getB2Workspace("owner", id, 11);
    expect(page).toMatchObject({ total: 201, page: 11, historyCount: 0, tasks: [{ review: { text: "排队时间过长 1" } }] });
    const first = getB2Workspace("owner", id);
    expect(first.feedbacks).toHaveLength(B2_PAGE_SIZE);
    expect(first.feedbacks[0].id).toBe(original.review.id);
    expect(first.tasks[0].id).toBe(original.id);
    expect(first.tasks[1].review.text).toBe("排队时间过长 200");
    const checking = beginB2Run("owner", original.id, { action: "revise", revision: original.revision, message: "写得简单些。" });
    const { findRelatedFeedback } = getB2GenerationContext("owner", checking);
    if (!findRelatedFeedback) throw new Error("店内评价缺少本轮商家补充的查询权限。");
    expect(findRelatedFeedback({ terms: ["排队"], limit: 2 })).toEqual({
      scanned: 30, matched: 30, returned: 2, hasMore: true,
      excerpts: [{ text: "排队时间过长 200", truncated: false }, { text: "排队时间过长 199", truncated: false }],
    });
    expect(findRelatedFeedback({ terms: ["171"], limit: 5 }).excerpts).toEqual([{ text: "排队时间过长 171", truncated: false }]);
    expect(findRelatedFeedback({ terms: ["170"], limit: 5 })).toEqual({
      scanned: 30, matched: 0, returned: 0, hasMore: false, excerpts: [],
    });
    const stopped = patchB2Task("owner", checking.id, { action: "cancel_run", revision: checking.revision });
    expect(/** 停止后不能复用已取得的查询授权。 */ (): void => { findRelatedFeedback({ terms: ["排队"], limit: 5 }); }).toThrow(/更新/);
    reviewB2Tasks("owner", decision([stopped], "adopt"));
    expect(getB2Workspace("owner", id, 11)).toMatchObject({ page: 10, total: 200, historyCount: 1 });
    expect(getB2Workspace("owner", id, 1, "history").tasks).toEqual([getB2Task("owner", task.id)]);
    saveB2Preferences("owner", { shopId: id, voice: "", examples: [], version: 0, autoDraft: false });
    recordVisit(store.cards[0].cardId, randomUUID(), { score: 1, text: "还没开门。", itemId: null, tagIds: [] });
    const pending = getB2Workspace("owner", id);
    expect(pending.total).toBe(201);
    expect(pending.feedbacks[0].text).toBe("还没开门。");
    expect(pending.tasks).toHaveLength(B2_PAGE_SIZE - 1);
  });

it("人工核实、可审核、失败、生成和待起草按优先级排列，过期手动任务按失败处理", /** 用多条真实任务核对排列。 */ (): void => {
  vi.useFakeTimers();
  const { store, task } = feedbackTask();
  const expired = startDraft(task);
  vi.setSystemTime(Date.now() + B2_RUN_LEASE_MS);
  const manual = anotherTask(store, "应核实的问题");
  const run = startDraft(manual);
  finishB2Run("owner", manual.id, run.run!.id, result("谢谢您反馈到店体验。", true));
  const normal = generated(anotherTask(store, "已经收到。"));
  const failed = startDraft(anotherTask(store, "起草失败。"));
  failB2Run("owner", failed.id, failed.run!.id, "生成失败。");
  const running = startDraft(anotherTask(store, "起草中。"));
  const queued = anotherTask(store, "排队中。");
  const blocked = anotherTask(store, "怀疑重复扣款。");
  const blank = anotherTask(store, "等待手动起草。");
  patchB2Task("owner", blank.id, { action: "cancel_run", revision: blank.revision });
  const page = getB2Workspace("owner", task.shopId, 1, "pending", { scope: "auto" });
  expect(page.tasks.map(t => t.id)).toEqual([blocked, manual, normal, failed, expired, queued, running, blank].map(t => t.id));
  expect(page.tasks.map(b2Status)).toEqual(["queued", "ready", "ready", "failed", "failed", "queued", "running", "pending"]);
});

it("修改事实、偏好或重新起草不能清除已命中的核实提醒",
  /** 旧版补问和显式核实标记都应保护未重写的草稿。 */ (): void => {
    const { task, store } = feedbackTask();
    const started = startDraft(task);
    const flagged = finishB2Run("owner", task.id, started.run!.id, result("抱歉让您等了这么久。", true));
    const changed = patchB2Task("owner", flagged.id, {
      action: "save_facts", revision: flagged.revision, facts: { ...flagged.facts, verifiedFacts: "顾客已离店。" },
    });
    expect(changed.analysis).toMatchObject({ summary: "", needsHuman: true });
    const other = legacyAnalysis(generated(anotherTask(store)), ["本次处理结果是什么？"]);
    saveB2Preferences("owner", { shopId: task.shopId, voice: "自然", examples: [], version: 0 });
    for (const id of [task.id, other.id]) {
      const after = getB2Task("owner", id);
      expect(after.analysis?.needsHuman).toBe(true);
      expect(/** 不允许通过清除提示绕过人工核实。 */ () => reviewB2Tasks("owner",
        decision([after], "skip", "batch"))).toThrow(/单独核实/);
      const ready = generated(after);
      expect(b2CanBatch(ready)).toBe(false);
      expect(reviewB2Tasks("owner", decision([ready], "adopt", "single"))[0].decision?.kind).toBe("adopt");
    }
  });

it("若历史任务误关联到高分确认稿，无论通过详情、审核还是模型样例入口都不会放行",
  /** 模拟旧数据错误，确保以原始 A1 评分为准。 */ (): void => {
    const { task, store } = feedbackTask();
    const previous = legacyConfirmed(generated(task));
    const other = anotherTask(store);
    withShopDb(/** 历史输入变为高分，任务快照里仍保留旧低分。 */ db => db.prepare(
      "UPDATE store_feedback SET payload=json_set(payload,'$.score',5) WHERE visit=?",
    ).run(task.review.id));
    expect(/** 禁止绕过列表打开。 */ () => getB2Task("owner", task.id)).toThrow(/找不到/);
    expect(/** 禁止审核错配任务。 */ () => reviewB2Tasks("owner", decision([previous], "adopt"))).toThrow(/找不到/);
    expect(getB2Workspace("owner", task.shopId)).toMatchObject({ total: 1, feedbacks: [{ id: other.review.id }] });
    expect(getB2GenerationContext("owner", startDraft(other)).readExamples({ limit: 4 })).toEqual([]);
    withShopDb(/** 原始评分恢复为低分，但旧任务中保留了异常高分。 */ db => {
      db.prepare("UPDATE store_feedback SET payload=json_set(payload,'$.score',2) WHERE visit=?").run(task.review.id);
      db.prepare("UPDATE b2_reply_tasks SET payload=json_set(payload,'$.review.score',5) WHERE id=?").run(task.id);
    });
    expect(/** 不将异常历史稿误作当前真实任务。 */ () => getB2Task("owner", task.id)).toThrow(/找不到/);
    expect(/** 重复进入不覆盖旧数据，也不因唯一约束报数据库错误。 */ () => createB2Task("owner",
      { shopId: task.shopId, mode: "feedback", feedbackId: task.review.id })).toThrow(/不匹配/);
  });

it("用作口吻样例的旧确认稿被替换后，读过它的运行不可继续或交付",
  /** 未查询样例的运行不受影响，重新查询不会再返回已失效的版本。 */
  (): void => {
    const { store, task } = feedbackTask();
    const saved = legacyConfirmed(generated(task));
    const running = startDraft(anotherTask(store));
    const context = getB2GenerationContext("owner", running);
    const untouched = getB2GenerationContext("owner", startDraft(anotherTask(store, "窗边很舒服。")));
    expect(context.readExamples({ limit: 4 })).toEqual([{ source: "approved", text: saved.draft }]);
    patchB2Task("owner", saved.id, { action: "save_draft", revision: saved.revision, draft: "手动替换。" });
    expect(context.isActive()).toBe(false);
    expect(untouched.readExamples({ limit: 4 })).toEqual([]);
    expect(/** 交付事务再次检查，不能依赖出站前检查。 */ (): void => {
      finishB2Run("owner", running.id, context.runId, result(), context.verifyStore);
    }).toThrow(/资料已有更新/);
    expect(getB2Task("owner", running.id).draft).toBe("");
  },
);

it("商家可无稿补记实发正文，重试只回读，不能补成草稿或覆盖历史",
  /** 校验当前双版本、零版本、空白、长度和实际样例来源。 */
  (): void => {
    const { store, task } = feedbackTask();
    const { id, revision, draftVersion } = task;
    const patch = { action: "mark_replied", revision, draftVersion };
    for (const repliedDraft of [undefined, "  ", "字".repeat(4001)]) {
      expect(/** 无稿必须有实发内容。 */ (): B2Task => patchB2Task("owner", id, { ...patch, repliedDraft })).toThrow();
    }
    const actual = { ...patch, repliedDraft: "今晚让您久等了，很抱歉。" };
    for (const stale of [{ revision: revision + 1 }, { draftVersion: draftVersion + 1 }]) {
      expect(/** 不接受其他窗口提供的过期版本。 */ (): B2Task => patchB2Task("owner", id, { ...actual, ...stale }))
        .toThrow(expect.objectContaining({ status: 409 }));
    }
    const recorded = patchB2Task("owner", id, actual);
    expect(recorded).toMatchObject({ draft: "", draftVersion: 0, repliedDraftVersion: null, repliedDraft: actual.repliedDraft });
    expect(patchB2Task("owner", id, actual)).toEqual(recorded);
    expect(/** 最新任务版本也不能重新登记。 */ (): B2Task =>
      patchB2Task("owner", id, { ...actual, revision: recorded.revision, repliedDraft: "覆盖回复。" }),
    ).toThrow(/已有实际回复/);
    const next = getB2GenerationContext("owner", startDraft(anotherTask(store)));
    expect(next.readExamples({ limit: 4 })).toEqual([{ source: "replied", text: actual.repliedDraft }]);
    expect(getB2Task("owner", id).repliedDraftVersion).toBeNull();
  },
);

it("实发内容与采用稿分开保存，后续编辑、备注和处理完成均保留当时的两份正文",
  /** 处理完成只影响跟进，不恢复批量资格，也不改变回复决定。 */
  (): void => {
    const task = generated(feedbackTask().task);
    const [adopted] = reviewB2Tasks("owner", decision([task], "adopt"));
    const repliedDraft = "谢谢你告诉我们，当晚让您久等了。";
    let current = patchB2Task("owner", task.id, {
      action: "mark_replied", revision: adopted.revision, draftVersion: adopted.draftVersion, repliedDraft,
    });
    expect(current).toMatchObject({ draft: task.draft, decision: adopted.decision, repliedDraft, repliedDraftVersion: null });
    for (const patch of [
      { action: "save_draft", draft: "另外编辑的草稿。" },
      { action: "set_handling", handlingStatus: "in_progress", handlingNote: "店长已接手。" },
      { action: "set_handling", handlingStatus: "resolved", handlingNote: "已核对并解释原因。" },
    ]) {
      current = patchB2Task("owner", task.id, { ...patch, revision: current.revision });
      expect(current).toMatchObject({ decision: adopted.decision, repliedDraft, repliedDraftVersion: null });
      expect(b2CanBatch(current)).toBe(false);
    }
  },
);
