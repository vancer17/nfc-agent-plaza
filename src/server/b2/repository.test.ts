/** B2 任务的归属、事实与草稿版本、运行恢复和真实反馈隔离验收。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { B2GenerationResult, B2Task } from "@/domain/b2/schema";
import { readActivity, recordVisit } from "@/server/shops/activity";
import { createShop, saveShop, withShopDb } from "@/server/shops/store";
import { reviewReady } from "../../../test/fixtures/review";
import {
  B2_RUN_LEASE_MS, beginB2Run, createB2Task, failB2Run, finishB2Run,
  getB2GenerationContext, getB2Preferences, getB2Task, getB2Workspace, patchB2Task, saveB2Preferences,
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

function result(draft = "谢谢您认可菜品，也很抱歉让您等了这么久。"): B2GenerationResult {
  return {
    message: "已分别回应口味与等待体验，未加入未经确认的整改措施。",
    draft,
    analysis: {
      summary: "评价包含口味认可和等待投诉。",
      topics: [{ name: "等待", sentiment: "negative", evidence: "等了四十分钟" }],
      usedSources: ["当前顾客原文"], missingFacts: ["尚未核实等待原因"],
      suggestedActions: ["核对当时出餐情况"], needsHuman: false,
    },
    questions: [],
  };
}

function generated(task: B2Task): B2Task {
  const running = beginB2Run("owner", task.id, { revision: task.revision, message: "帮我起草一版回复。" });
  return finishB2Run("owner", task.id, running.run!.id, result());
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

it("不能把高分已确认草稿或另一家门店反馈当成当前门店的内部评价", () => {
  const { store, feedbackId } = feedbackTask();
  const positive = randomUUID();
  recordVisit(store.cards[0].cardId, positive, { score: 5, text: "这次分量很足。", itemId: null, tagIds: [store.facts.find(item => item.enabled)!.id] });
  expect(getB2Workspace("owner").feedbacks).toHaveLength(1);
  expect(() => createB2Task("owner", { shopId: store.merchant.id, mode: "feedback", feedbackId: positive })).toThrow(/内部反馈/);
  const another = shop("owner", "另一家店");
  expect(() => createB2Task("owner", { shopId: another.merchant.id, mode: "feedback", feedbackId })).toThrow(/内部反馈/);
});

it("预演保存场景事实但不增加真实访问、反馈或相关评价样本", () => {
  const { store } = feedbackTask();
  const before = readActivity([store]);
  const rehearsal = createB2Task("owner", {
    shopId: store.merchant.id, mode: "rehearsal",
    scenario: { text: "模拟：服务员态度不好。", score: 1, verifiedFacts: "这是训练场景", authorizedActions: "可以请负责人沟通" },
  });
  expect(rehearsal.review.sourceKind).toBe("rehearsal");
  expect(rehearsal.facts).toEqual({ verifiedFacts: "这是训练场景", authorizedActions: "可以请负责人沟通", completedActions: "" });
  expect(readActivity([store])).toEqual(before);
  expect(getB2Workspace("owner").feedbacks).toHaveLength(1);
});

it("其他经营者不能读取、修改、确认或生成同一任务，不能获取门店偏好", () => {
  const { store, task } = feedbackTask();
  expect(() => getB2Task("other", task.id)).toThrow(/找不到/);
  expect(() => patchB2Task("other", task.id, { action: "save_draft", revision: task.revision, draft: "改写" })).toThrow(/找不到/);
  expect(() => beginB2Run("other", task.id, { revision: task.revision, message: "起草回复" })).toThrow(/找不到/);
  expect(() => getB2Preferences("other", store.merchant.id)).toThrow(/找不到/);
});

it("首轮草稿无需确认即可复制和登记人工回复，两者均不会自动解决问题", () => {
  let { task } = feedbackTask();
  task = generated(task);
  task = patchB2Task("owner", task.id, { action: "copied", revision: task.revision, draftVersion: task.draftVersion });
  expect(task.copiedAt).not.toBeNull();
  expect(task.approvedVersion).toBeNull();
  expect(task.copiedDraftVersion).toBe(task.draftVersion);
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
  task = patchB2Task("owner", task.id, { action: "confirm", revision: task.revision, draftVersion: task.draftVersion });
  const old = task;
  task = patchB2Task("owner", task.id, { action: "save_draft", revision: task.revision, draft: "商家自己编辑的新稿。" });
  expect(task.approvedVersion).toBeNull();
  expect(task.draftVersion).toBe(old.draftVersion + 1);
  expect(() => patchB2Task("owner", task.id, { action: "save_draft", revision: old.revision, draft: "旧窗口" })).toThrow(/已有更新/);
  task = patchB2Task("owner", task.id, { action: "confirm", revision: task.revision, draftVersion: task.draftVersion });
  task = patchB2Task("owner", task.id, { action: "save_facts", revision: task.revision, facts: { verifiedFacts: "顾客已离店", authorizedActions: "", completedActions: "" } });
  expect(task.approvedVersion).toBeNull();
  expect(task.analysis).toBeNull();
});

it("并发生成互斥；人工编辑期间迟到的模型结果不会覆盖最新文字", () => {
  const { task } = feedbackTask();
  const running = beginB2Run("owner", task.id, { revision: task.revision, message: "起草" });
  expect(getB2Task("owner", task.id).messages[0].content).toBe("起草");
  expect(() => beginB2Run("owner", task.id, { revision: running.revision, message: "重复起草" })).toThrow(/正在生成/);
  const edited = patchB2Task("owner", task.id, { action: "save_draft", revision: running.revision, draft: "我已人工处理，不用继续生成。" });
  expect(edited.run).toBeNull();
  expect(() => finishB2Run("owner", task.id, running.run!.id, result("迟到的草稿"))).toThrow(/未覆盖/);
  expect(failB2Run("owner", task.id, running.run!.id, "旧请求错误").draft).toBe(edited.draft);
  expect(getB2Task("owner", task.id).messages).toHaveLength(1);
});

it("运行租约过期后恢复，原输入保留；旧结果不能抢占新一轮生成", () => {
  const { task } = feedbackTask();
  const running = beginB2Run("owner", task.id, { revision: task.revision, message: "起草回复" });
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + B2_RUN_LEASE_MS + 1000);
  const recovered = getB2Task("owner", task.id);
  expect(recovered.run).toBeNull();
  expect(recovered.runError).toMatch(/保留/);
  expect(recovered.messages[0].content).toBe("起草回复");
  const retried = beginB2Run("owner", task.id, { revision: recovered.revision, message: "请继续" });
  expect(() => finishB2Run("owner", task.id, running.run!.id, result())).toThrow(/未覆盖/);
  expect(finishB2Run("owner", task.id, retried.run!.id, result()).draftVersion).toBe(1);
});

it("模型失败保留已有草稿与本轮补充，重试直接交付完整回复", () => {
  let { task } = feedbackTask();
  task = generated(task);
  const draft = task.draft;
  let running = beginB2Run("owner", task.id, { revision: task.revision, message: "说得自然一些" });
  task = failB2Run("owner", task.id, running.run!.id, "服务暂时不可用，请重试。");
  expect(task.draft).toBe(draft);
  expect(task.messages.at(-2)?.content).toBe("说得自然一些");
  expect(task.messages.at(-1)?.kind).toBe("error");
  running = beginB2Run("owner", task.id, { revision: task.revision, message: "短一点，直接回应等待。" });
  const revised = "结账让你等了这么久，不好意思，耽误你时间了。";
  task = finishB2Run("owner", task.id, running.run!.id, { draft: revised, message: "", analysis: null, questions: [] });
  expect(task.draft).toBe(revised);
  expect(task.approvedVersion).toBeNull();
  expect(task.analysis).toBeNull();
  expect(task.replyNote).toBe("");
  expect(task.questions).toEqual([]);
  expect(task.messages.at(-1)?.role).toBe("user");
});

it("偏好按版本保存；生成上下文仅包含同店真实已确认回复", () => {
  const initial = feedbackTask();
  const store = initial.store;
  let task = initial.task;
  expect(getB2Preferences("owner", store.merchant.id).version).toBe(0);
  const input = { shopId: store.merchant.id, version: 0, voice: "简短自然", policy: "先核查再处理", contact: "门店前台", examples: ["谢谢你喜欢我们的菜。"] };
  expect(saveB2Preferences("owner", input).version).toBe(1);
  expect(() => saveB2Preferences("owner", input)).toThrow(/已更新/);
  task = generated(task);
  const otherId = randomUUID();
  recordVisit(store.cards[0].cardId, otherId, { score: 2, text: "店里有点吵。", itemId: null, tagIds: [] });
  const another = createB2Task("owner", { shopId: store.merchant.id, mode: "feedback", feedbackId: otherId });
  expect(getB2GenerationContext("owner", another).acceptedReplies).toEqual([]);
  task = patchB2Task("owner", task.id, { action: "confirm", revision: task.revision, draftVersion: task.draftVersion });
  const context = getB2GenerationContext("owner", another);
  expect(context.acceptedReplies).toEqual([{ reviewText: task.review.text, reply: task.draft }]);
  expect(context.relatedFeedback).toHaveLength(1);
  expect(context.preferences.voice).toBe("简短自然");
  const voiceOnly = saveB2Preferences("owner", {
    shopId: store.merchant.id, version: 1, voice: "像店主本人说话", examples: [],
  });
  expect(voiceOnly).toMatchObject({ voice: "像店主本人说话", policy: input.policy, contact: input.contact, version: 2 });
});

it("门店回复设置变更撤销旧批准并取消旧租约，迟到失败不能清除新一轮运行", () => {
  const initial = feedbackTask();
  let task = generated(initial.task);
  task = patchB2Task("owner", task.id, { action: "confirm", revision: task.revision, draftVersion: task.draftVersion });
  const draft = task.draft;
  const preference = { shopId: initial.store.merchant.id, version: 0, voice: "简洁", policy: "", contact: "", examples: [] };
  saveB2Preferences("owner", preference);
  task = getB2Task("owner", task.id);
  expect(task.draft).toBe(draft);
  expect(task.approvedVersion).toBeNull();
  const running = beginB2Run("owner", task.id, { revision: task.revision, message: "按设置重写" });
  saveB2Preferences("owner", { ...preference, version: 1, policy: "保持简短，不写店名" });
  task = getB2Task("owner", task.id);
  expect(task.run).toBeNull();
  expect(task.runError).toMatch(/设置已更新/);
  const current = beginB2Run("owner", task.id, { revision: task.revision, message: "请按新的处理规则起草" });
  expect(failB2Run("owner", task.id, running.run!.id, "旧模型失败").run?.id).toBe(current.run?.id);
  expect(() => finishB2Run("owner", task.id, running.run!.id, result())).toThrow(/未覆盖/);
  expect(finishB2Run("owner", task.id, current.run!.id, result()).run).toBeNull();
});


it("改写、资料和偏好更新保留真实回复快照，口吻样本不会错用后来编辑的新稿", () => {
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
  const anotherId = randomUUID();
  recordVisit(initial.store.cards[0].cardId, anotherId, { score: 1, text: "结账等得有点久。", itemId: null, tagIds: [] });
  const another = createB2Task("owner", { shopId: task.shopId, mode: "feedback", feedbackId: anotherId });
  expect(getB2GenerationContext("owner", another).acceptedReplies).toEqual([{ reviewText: task.review.text, reply: delivered }]);
});

it("生成期间仍可记录已复制的旧稿，记录不取消运行也不误指向后来生成的版本", () => {
  let { task } = feedbackTask();
  task = generated(task);
  const oldVersion = task.draftVersion;
  task = beginB2Run("owner", task.id, { revision: task.revision, message: "再简短一些。" });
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

it("旧任务的人工回复在首次修改前补齐快照，历史文字与原评价均保留", () => {
  let { task } = feedbackTask();
  task = generated(task);
  task = patchB2Task("owner", task.id, { action: "mark_replied", revision: task.revision, draftVersion: task.draftVersion });
  const original = task;
  withShopDb(db => db.prepare("UPDATE b2_reply_tasks SET payload=json_remove(payload,'$.copiedDraftVersion','$.repliedDraftVersion','$.repliedDraft') WHERE id=?").run(task.id));
  task = patchB2Task("owner", task.id, { action: "save_draft", revision: task.revision, draft: "之后修改的正文。" });
  expect(task.repliedDraft).toBe(original.draft);
  expect(task.repliedDraftVersion).toBe(original.draftVersion);
  expect(task.manuallyRepliedAt).toBe(original.manuallyRepliedAt);
  expect(task.review).toEqual(original.review);
});
