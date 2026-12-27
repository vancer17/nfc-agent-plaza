// @vitest-environment node
/** B2 手动批次在隔离门店中测试真实入队、关闭页面、重领、版本及审核约束。 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/b2/batch/route";
import { b2BatchState, type B2BatchItem, type B2Task } from "@/domain/b2/schema";
import { recordVisit } from "@/server/shops/activity";
import { createShop, saveShop } from "@/server/shops/store";
import { applyB2Batch, getB2BatchProgress } from "./batch";
import { claimB2Draft, releaseB2Draft } from "./queue";
import {
  B2_RUN_LEASE_MS, beginB2Run, createB2Task, finishB2Run, getB2GenerationContext, getB2Task, getB2Workspace,
  importB2Reviews, patchB2Task, reviewB2Tasks, saveB2Preferences,
} from "./repository";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

const token = "b".repeat(64);
const owner = createHash("sha256").update(token).digest("hex");
const result = { message: "", draft: "谢谢您分享这次体验。", questions: [], analysis: null };
let directory: string, shopId: string, cardId: string;

beforeEach(() => {
  vi.useFakeTimers();
  directory = mkdtempSync(join(tmpdir(), "b2-batch-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  const draft = createShop(owner, { name: "批量回复测试店", category: "other" });
  shopId = draft.merchant.id;
  cardId = saveShop(owner, shopId, { ...draft, enabledApps: ["a1"], status: "active" }).cards[0].cardId;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

/** 按未创建任务的页面快照发起操作。 */
function feedback(score = 5, text = "很满意这次体验。"): B2BatchItem {
  const feedbackId = randomUUID();
  recordVisit(cardId, feedbackId, { score, text, itemId: null, tagIds: [], contentKind: "original" });
  return { feedbackId };
}

function snapshot({ id, revision, draftVersion, review }: B2Task): B2BatchItem {
  return { feedbackId: review.id, task: { id, revision, draftVersion } };
}

function start(items: B2BatchItem[]) {
  const response = applyB2Batch(owner, { shopId, action: "draft", items });
  if (!response.batchId || !response.tasks) throw new Error("缺少批次编号或任务。");
  return { batchId: response.batchId, tasks: response.tasks, progress: response.progress };
}

it("批量起草覆盖所有星级及无评分平台评价，开关变化不取消手动队列，不自动采用", () => {
  saveB2Preferences(owner, { shopId, voice: "", examples: [], version: 0, autoDraft: false });
  const items = [1, 2, 3, 4, 5].map(n => feedback(n));
  const imported = importB2Reviews(owner, shopId, [{ platform: "xiaohongshu", text: "谢谢耐心解答。", score: null }]);
  items.push({ feedbackId: imported.feedbackId! });
  expect(claimB2Draft()).toBeNull();
  const { batchId, progress } = start(items);
  expect(progress).toMatchObject({ batchId, total: 6, queued: 6, running: 0, ready: 0 });
  expect(() => start(items)).toThrow(/刷新/);
  const first = claimB2Draft()!;
  expect(first.task.automation?.batchId).toBe(batchId);
  expect(claimB2Draft()).toBeNull();
  saveB2Preferences(owner, { shopId, voice: "", examples: [], version: 1, autoDraft: true, autoScores: [1] });
  saveB2Preferences(owner, { shopId, voice: "", examples: [], version: 2, autoDraft: false });
  expect(getB2Workspace(owner, shopId, 1, "pending", { status: "ready" })).toMatchObject({
    total: 0, activeBatches: [{ batchId, queued: 5, running: 1 }],
  });
  finishB2Run(owner, first.task.id, first.runId, result);
  for (let i = 1; i < items.length; i++) {
    const claim = claimB2Draft()!;
    expect(claim.task.review.id).toBe(items[i].feedbackId);
    const context = getB2GenerationContext(owner, claim.task);
    if (claim.task.review.score === null) expect(context.relatedFeedback).toHaveLength(0);
    finishB2Run(owner, claim.task.id, claim.runId, result);
  }
  expect(getB2BatchProgress(owner, { shopId, batchId })).toMatchObject({ ready: 6, queued: 0, running: 0 });
  const data = getB2Workspace(owner, shopId);
  expect(data).toMatchObject({ activeBatches: [], pendingCount: 6, historyCount: 0 });
  for (const task of data.tasks) {
    expect(b2BatchState(task.review, task)).toBe("adopt");
    expect(task).toMatchObject({ manuallyRepliedAt: null, decision: null, draft: result.draft, draftVersion: 1 });
  }
  expect(claimB2Draft()).toBeNull();
});

it("无稿、已有草稿可一起标记无需回复并撤销，未授权或需核实的评价不产生任何任务", () => {
  saveB2Preferences(owner, { shopId, voice: "", examples: [], version: 0, autoDraft: false });
  const fresh = feedback(), other = feedback(), risk = feedback(5, "扣了两次钱");
  const skip = (items: B2BatchItem[]) => applyB2Batch(owner, { shopId, action: "skip", items });
  expect(() => skip([fresh, risk])).toThrow(/单独处理/);
  expect(() => start([fresh, risk])).toThrow(/单独处理/);
  expect(() => start([fresh, { feedbackId: randomUUID() }])).toThrow(/找不到/);
  expect(() => applyB2Batch("stranger", { shopId, action: "draft", items: [fresh] })).toThrow(/找不到/);
  expect(getB2Workspace(owner, shopId).tasks).toHaveLength(0);
  const prior = createB2Task(owner, { shopId, ...other, mode: "feedback" });
  const saved = patchB2Task(owner, prior.id, { action: "save_draft", revision: prior.revision, draft: "已写好的回复。" });
  expect(() => skip([fresh, snapshot(prior)])).toThrow(/已有更新/);
  expect(() => start([fresh, snapshot(saved)])).toThrow(/重新选择/);
  const { tasks } = skip([fresh, snapshot(saved)]);
  expect(tasks?.map(task => task.decision?.draft)).toEqual(["", "已写好的回复。"]);
  expect(getB2Workspace(owner, shopId).historyCount).toBe(2);
  const items = tasks!.map(task => snapshot(task).task);
  reviewB2Tasks(owner, { shopId, scope: "batch", action: "reopen", items });
  expect(getB2Workspace(owner, shopId)).toMatchObject({ historyCount: 0, pendingCount: 3 });
  expect(claimB2Draft()).toBeNull();
});

it("跨批次取消只停止仍在本批的条目，保留已生成和人工接管的内容，拒绝迟到回写", () => {
  const { batchId, tasks } = start([feedback(), feedback(), feedback(), feedback(), feedback()]);
  const other = start([feedback()]);
  const one = claimB2Draft()!;
  finishB2Run(owner, one.task.id, one.runId, result);
  const running = claimB2Draft()!;
  const edited = patchB2Task(owner, tasks[2].id, { action: "save_draft", revision: tasks[2].revision, draft: "人工回复。" });
  const manual = beginB2Run(owner, tasks[3].id, { revision: tasks[3].revision, message: "请简短一些" });
  expect(() => applyB2Batch("other", { shopId, action: "cancel", batchId })).toThrow(/找不到/);
  expect(() => getB2BatchProgress(owner, { shopId: randomUUID(), batchId })).toThrow(/找不到/);
  const cancel = () => applyB2Batch(owner, { shopId, action: "cancel", batchId });
  expect(cancel().progress).toMatchObject({ ready: 1, cancelled: 4, queued: 0, running: 0 });
  expect(cancel().progress).toMatchObject({ ready: 1, cancelled: 4 });
  expect(() => finishB2Run(owner, running.task.id, running.runId, result)).toThrow(/未覆盖/);
  expect(getB2Task(owner, edited.id)).toEqual(edited);
  expect(getB2Task(owner, manual.id)).toEqual(manual);
  expect(claimB2Draft()?.task.automation?.batchId).toBe(other.batchId);
});

it("重领与退避保留批次，只有失败且未被编辑的版本可以直接重试", () => {
  const { batchId } = start([feedback(), feedback()]);
  const first = claimB2Draft()!;
  vi.advanceTimersByTime(B2_RUN_LEASE_MS + 1);
  const second = claimB2Draft()!;
  releaseB2Draft(second, "无法生成", false);
  const held = claimB2Draft()!;
  expect(held.task.id).toBe(first.task.id);
  expect(held.task.automation?.batchId).toBe(batchId);
  expect(() => finishB2Run(owner, first.task.id, first.runId, result)).toThrow(/未覆盖/);
  releaseB2Draft(held, "服务繁忙", true);
  expect(getB2BatchProgress(owner, { shopId, batchId })).toMatchObject({ queued: 1, failed: 1 });
  vi.advanceTimersByTime(10000);
  releaseB2Draft(claimB2Draft()!, "无法生成", true);
  const failed = getB2BatchProgress(owner, { shopId, batchId });
  expect(failed.retryItems).toHaveLength(2);
  const saved = failed.retryItems![0].task!;
  patchB2Task(owner, saved.id, { action: "save_draft", revision: saved.revision, draft: "已手写。" });
  expect(() => start(failed.retryItems!)).toThrow(/已有更新/);
  const remaining = getB2BatchProgress(owner, { shopId, batchId });
  expect(remaining.retryItems).toHaveLength(1);
  const retry = start(remaining.retryItems!);
  expect(retry.batchId).not.toBe(batchId);
  expect(getB2BatchProgress(owner, { shopId, batchId })).toEqual({
    batchId, queued: 0, running: 0, total: 2, failed: 2, ready: 0, cancelled: 0,
  });
  const claim = claimB2Draft()!;
  expect(claim.task.automation?.attempts).toBe(1);
});

it("批量接口校验身份、来源、重复编号及本页上限，进度结果不可缓存", async () => {
  const path = "http://site.test/api/b2/batch";
  const cookie = "shop_manager=" + token;
  const send = (items: B2BatchItem[], origin = "http://site.test") => POST(new Request(path, {
    method: "POST", headers: { cookie, origin }, body: JSON.stringify({ shopId, action: "draft", items }),
  }));
  const item = feedback(4);
  expect((await send([item], "https://another.test")).status).toBe(403);
  expect((await send([item, item])).status).toBe(422);
  expect((await send(Array.from({ length: 21 }, () => ({ feedbackId: randomUUID() })))).status).toBe(422);
  const { batchId } = await (await send([item])).json();
  const status = await GET(new Request(path + "?shop=" + shopId + "&batch=" + batchId, { headers: { cookie } }));
  expect(status.headers.get("cache-control")).toContain("no-store");
  expect(await status.json()).toMatchObject({ progress: { total: 1, queued: 1, batchId } });
  expect((await send([item])).status).toBe(409);
});
