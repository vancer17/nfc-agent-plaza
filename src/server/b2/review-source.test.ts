// @vitest-environment node
/** 门店回复统一来源验收。只在隔离的 SQLite 中记录反馈与平台原评。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readActivity, recordVisit } from "@/server/shops/activity";
import { createShop, saveShop, withShopDb } from "@/server/shops/store";
import { B2_PAGE_SIZE, type B2ImportRow } from "@/domain/b2/schema";
import { reviewPlatformLinks, reviewPlatformWebUrl } from "@/lib/review-platforms";
import { applyB2Batch } from "./batch";
import { b2DeliverySchema } from "./delivery";
import {
  B2_RUN_LEASE_MS, beginB2Run, createB2Task, failB2Run, finishB2Run, getB2GenerationContext, getB2Task, getB2Workspace, importB2Reviews,
  patchB2Task, reviewB2Tasks, saveB2Preferences,
} from "./repository";
import { claimB2Draft } from "./queue";
import { countReadyReplies } from "./summary";

const owner = "operator";
const platform: B2ImportRow = { platform: "dianping", platformReviewId: "000987654321123456789", text: "环境不错。", score: 5 };
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "b2-platform-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

/** 新门店没有配置评价标签，仍可通过真实服务提交评价。 */
function store() {
  const draft = createShop(owner, { name: "测试新店", category: "other" });
  return saveShop(owner, draft.merchant.id, { ...draft, enabledApps: ["a1"], status: "active" });
}

/** 只有取得有效租约的商家才能读取当前平台评价的起草资料。 */
it("没有到店记录也可导入平台评价，去重，起草并登记回复，不污染店内统计", (): void => {
  const shop = store(), shopId = shop.merchant.id;
  const result = importB2Reviews(owner, shopId, [platform]);
  expect(result.added).toBe(1);
  expect(importB2Reviews(owner, shopId, [platform])).toEqual({ added: 0, duplicates: 1, feedbackId: result.feedbackId });
  const unscored: B2ImportRow = { platform: "xiaohongshu", text: "看上去很不错。", score: null };
  expect(importB2Reviews(owner, shopId, [{ ...unscored, rowKey: "a" }, { ...unscored, rowKey: "b" }]).added).toBe(2);
  expect(getB2Workspace(owner, shopId, 1, "pending", { score: "none", source: "xiaohongshu" }).total).toBe(2);
  expect(getB2Workspace(owner, shopId, 1, "pending", { score: "5", status: "pending" }).total).toBe(1);
  expect(getB2Workspace(owner, shopId, 1, "pending", { status: "ready" }).total).toBe(0);
  expect(claimB2Draft()).toBeNull();
  const pending = createB2Task(owner, { shopId, mode: "feedback", feedbackId: result.feedbackId });
  expect(pending.review).toMatchObject({ ...platform, sourceKind: "platform_review", sourceLabel: "大众点评" });
  const running = beginB2Run(owner, pending.id, { action: "revise", revision: pending.revision, message: "比较店内其他反馈。" });
  const context = getB2GenerationContext(owner, running);
  expect(context.findRelatedFeedback).toBeUndefined();
  expect(context.readExamples({ limit: 1 })).toEqual([]);
  expect(/** 平台即使带商家原话也没有联系方式权限。 */ (): void => { context.readStore({ fields: ["profile", "contact"] }); }).toThrow(/无法查询/);
  const forged = { limit: 1, platform: "meituan" };
  expect(/** 不能在工具调用中指定其他平台。 */ (): void => { context.readExamples(forged); }).toThrow();
  const ready = patchB2Task(owner, pending.id, { revision: running.revision, action: "save_draft", draft: "谢谢您的认可！" });
  expect(countReadyReplies(owner, { shop: shopId }, new Headers())).toBe(1);
  const [adopted] = reviewB2Tasks(owner, { shopId, scope: "single", action: "adopt",
    items: [{ id: ready.id, revision: ready.revision, draftVersion: ready.draftVersion }] });
  expect(getB2Workspace(owner, shopId, 1, "history", { status: "adopted" }).total).toBe(1);
  patchB2Task(owner, adopted.id, { revision: adopted.revision, action: "mark_replied", draftVersion: adopted.draftVersion });
  expect(getB2Workspace(owner, shopId, 1, "history", { status: "replied" }).total).toBe(1);
  expect(countReadyReplies(owner, { shop: shopId }, new Headers())).toBe(0);
  expect(readActivity([shop]).feedbacks).toHaveLength(0);
  expect(getB2Workspace(owner, shopId, 1, "history", { status: "replied" }).total).toBe(1);
  expect(() => importB2Reviews("other", shopId, [platform])).toThrow(/找不到/);
  expect(() => getB2Task("other", adopted.id)).toThrow(/找不到/);
});

it("多选星级与无评分在分页前合并，门店、时间、待处理和历史共用筛选条件", () => {
  const shop = store(), shopId = shop.merchant.id;
  const unscored: B2ImportRow = { platform: "douyin", score: null, text: "没有星级。" };
  const skipped = importB2Reviews(owner, shopId, [unscored]);
  const task = createB2Task(owner, { shopId, mode: "feedback", feedbackId: skipped.feedbackId });
  reviewB2Tasks(owner, { shopId, scope: "single", action: "skip",
    items: [{ id: task.id, revision: task.revision, draftVersion: task.draftVersion }] });
  recordVisit(shop.cards[0].cardId, randomUUID(), { score: 1, text: "门口等候。", itemId: null, tagIds: [] });
  const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
  importB2Reviews(owner, shopId, [
    { ...unscored, text: "另一个无评分。" }, { ...platform, submitted: old },
    ...Array.from({ length: B2_PAGE_SIZE }, (_, i) => ({ ...platform, platformReviewId: "five-" + i })),
    ...Array.from({ length: B2_PAGE_SIZE }, (_, i) => ({ ...platform, platformReviewId: "four-" + i, score: 4 })),
  ]);
  importB2Reviews(owner, store().merchant.id, [platform]);
  const filters = { scores: "1,5,none", days: "1" } as const;
  const first = getB2Workspace(owner, shopId, 1, "pending", filters);
  const last = getB2Workspace(owner, shopId, 2, "pending", filters);
  expect(first).toMatchObject({ total: B2_PAGE_SIZE + 2, pendingCount: B2_PAGE_SIZE * 2 + 3, historyCount: 1 });
  expect(first.feedbacks).toHaveLength(B2_PAGE_SIZE);
  expect(last.feedbacks).toHaveLength(2);
  const rows = [...first.feedbacks, ...last.feedbacks];
  expect(new Set(rows.map(row => row.id)).size).toBe(B2_PAGE_SIZE + 2);
  expect(new Set(rows.map(row => row.score))).toEqual(new Set([1, 5, null]));
  expect(getB2Workspace(owner, shopId, 1, "history", filters)).toMatchObject({ total: 1, feedbacks: [{ id: skipped.feedbackId }] });
  expect(getB2Workspace(owner, shopId, 1, "history", { scores: "1,5" }).total).toBe(0);
  expect(getB2Workspace(owner, shopId, 1, "pending", { scores: "none" }).total).toBe(1);
  expect(getB2Workspace(owner, shopId, 1, "pending", { scores: "5,1", status: "queued" }).total).toBe(1);
  expect(getB2Workspace(owner, shopId, 1, "pending", { scores: "1,2,3,4,5,none" })).toEqual(getB2Workspace(owner, shopId));
  for (const tab of ["pending", "history"] as const) {
    expect(getB2Workspace(owner, shopId, 2, tab, { scores: "empty" }))
      .toMatchObject({ page: 1, total: 0, pendingCount: B2_PAGE_SIZE * 2 + 3, historyCount: 1, feedbacks: [], tasks: [] });
  }
});

it("商家导入须与绑定平台店号一致，冲突时整表回滚，保留原始评价和任务", () => {
  const original = store(), shopId = original.merchant.id;
  const poiId = "shopOne";
  const target = { id: randomUUID(), platform: platform.platform, displayName: "大众点评", poiId,
    webUrl: reviewPlatformWebUrl(platform.platform, poiId), ...reviewPlatformLinks(platform.platform, poiId),
    verifiedAt: new Date().toISOString() };
  saveShop(owner, shopId, { ...original, merchant: { ...original.merchant, reviewTargets: [target] } });
  expect(() => importB2Reviews(owner, shopId, [platform, { ...platform, platformShopId: "other" }])).toThrow(/分店/);
  expect(getB2Workspace(owner, shopId).total).toBe(0);
  expect(importB2Reviews(owner, shopId, [platform, { ...platform, platformShopId: poiId }]))
    .toEqual({ added: 1, duplicates: 1, importId: expect.any(String) });
  expect(() => importB2Reviews(owner, shopId, [{ ...platform, platformReviewId: "new" },
    { ...platform, text: "这条内容已变化。" }])).toThrow(/有差异/);
  expect(getB2Workspace(owner, shopId)).toMatchObject({ total: 1, feedbacks: [{ text: platform.text }] });
});

it("同一时间导入只定位本次新增的原评，排除重复项、其他门店和无权查询", () => {
  vi.useFakeTimers();
  const shopId = store().merchant.id;
  const other = store().merchant.id;
  const first = importB2Reviews(owner, shopId, [platform]);
  const row = { ...platform, text: "很方便。", score: null, platformReviewId: "123" };
  const next = importB2Reviews(owner, shopId, [platform, row]);
  expect(next).toEqual({ added: 1, duplicates: 1, importId: expect.any(String) });
  expect(next.importId).not.toBe(first.importId);
  expect(importB2Reviews(owner, shopId, [platform, row])).toEqual({ added: 0, duplicates: 2 });
  importB2Reviews(owner, other, [row]);
  const filters = { importId: next.importId };
  const current = getB2Workspace(owner, shopId, 1, "pending", filters);
  expect(current).toMatchObject({ total: 1, tasks: [], feedbacks: [{ text: row.text, score: null }] });
  expect(current.feedbacks[0]).not.toHaveProperty("importId");
  expect(getB2Workspace(owner, other, 1, "pending", filters).total).toBe(0);
  expect(() => getB2Workspace("other", shopId, 1, "pending", filters)).toThrow(/找不到/);
});

it("原视频的多条评论各自保留，拒绝跨平台、跨评价链接和错配快照", () => {
  const shopId = store().merchant.id;
  const first: B2ImportRow = { platform: "douyin", originalUrl: "https://www.douyin.com/video/123456789",
    text: "很有耐心。", score: null };
  const second = { ...first, text: "服务周到。" };
  expect(importB2Reviews(owner, shopId, [first, first, second])).toEqual({ added: 2, duplicates: 1, importId: expect.any(String) });
  expect(() => importB2Reviews(owner, shopId, [{ ...first, platform: "dianping" }])).toThrow(/原评价链接/);
  expect(() => importB2Reviews(owner, shopId, [{ ...platform, originalUrl: "https://www.dianping.com/review/other" }]))
    .toThrow(/原评价链接/);
  expect(importB2Reviews(owner, shopId, [platform, { ...platform, platformShopId: "store" }]))
    .toEqual({ added: 1, duplicates: 1, importId: expect.any(String) });
  const review = importB2Reviews(owner, shopId, [first]);
  const task = createB2Task(owner, { shopId, feedbackId: review.feedbackId, mode: "feedback" });
  withShopDb(db => db.prepare("UPDATE b2_reply_tasks SET payload=json_set(payload,'$.review.originalUrl',?) WHERE id=?")
    .run("https://www.douyin.com/video/987654321", task.id));
  expect(() => getB2Task(owner, task.id)).toThrow(/找不到/);
  expect(getB2Workspace(owner, shopId).feedbacks.map(row => row.id)).not.toContain(review.feedbackId);
});

it("新增门店按 1–3 星和投诉规则入队，关闭范围取消未完成任务，扩大范围不补跑历史", /** 比较工作台偏好与实际入队范围。 */ (): void => {
  const shop = store(), shopId = shop.merchant.id;
  /** 逐条提交独立到访的评分与原评，触发真实入队判断。 */
  const submit = (score: number, text: string): void => recordVisit(shop.cards[0].cardId, randomUUID(), {
    score, text, itemId: null, tagIds: [], contentKind: "original",
  });
  expect(getB2Workspace(owner, shopId).preferences).toMatchObject({ autoScores: [1, 2, 3], autoComplaints: true });
  for (const score of [1, 2, 3, 4, 5]) submit(score, "一次体验。");
  submit(5, "环境很好，不过建议改善排队。");
  expect(getB2Workspace(owner, shopId, 1, "pending", { status: "queued" }).total).toBe(4);
  expect(getB2Workspace(owner, shopId, 1, "pending", { source: "internal_feedback", priority: "attention", days: "1" }).total).toBe(3);
  const settings = { shopId, version: 0, examples: [], voice: "", autoScores: [1, 3, 4], autoComplaints: false };
  expect(saveB2Preferences(owner, settings).version).toBe(1);
  expect(getB2Workspace(owner, shopId, 1, "pending", { status: "queued" }).total).toBe(2);
  expect(getB2Workspace(owner, shopId, 1, "pending", { score: "4", status: "queued" }).total).toBe(0);
  submit(4, "再次到店。");
  expect(getB2Workspace(owner, shopId, 1, "pending", { score: "4", status: "queued" }).total).toBe(1);
  expect(/** 开启自动起草时不能保存空范围。 */ (): void => {
    saveB2Preferences(owner, { ...settings, version: 1, autoScores: [] });
  }).toThrow(/至少选择/);
});

it("从未设置偏好的旧店和缺少范围的旧偏好继续只自动起草 1–2 星", /** 用历史偏好核对工作台默认值与自动起草。 */ (): void => {
  const shop = store(), shopId = shop.merchant.id;
  withShopDb(/** 构造尚未创建偏好记录的旧店。 */ (db: DatabaseSync): void => {
    db.prepare("DELETE FROM b2_reply_preferences WHERE shop=?").run(shopId);
  });
  expect(getB2Workspace(owner, shopId).preferences).toMatchObject({ autoScores: [1, 2], autoComplaints: false });
  withShopDb(/** 写入未指定自动起草范围的历史格式。 */ (db: DatabaseSync): void => {
    db.prepare("INSERT INTO b2_reply_preferences(shop,owner,version,payload) VALUES(?,?,1,?)")
      .run(shopId, owner, JSON.stringify({ autoDraft: true, voice: "克制" }));
  });
  recordVisit(shop.cards[0].cardId, randomUUID(), { score: 3, text: "投诉等位", itemId: null, tagIds: [] });
  expect(getB2Workspace(owner, shopId)).toMatchObject({ total: 1, tasks: [], preferences: { voice: "克制", autoScores: [1, 2] } });
  expect(getB2Workspace(owner, shopId, 1, "pending", { scope: "auto" })).toMatchObject({ total: 0, effectiveScores: [1, 2] });
});

it("主动跟随偏好含高星投诉，偏好外待审核数与角标采用同一就绪规则，时间、门店和历史独立", () => {
  const shop = store(), shopId = shop.merchant.id;
  const query = (scope: "auto" | "outside", days?: "1") => getB2Workspace(owner, shopId, 1, "pending", { scope, days });
  const record = (score: number, text: string) => {
    const id = randomUUID();
    recordVisit(shop.cards[0].cardId, id, { score, text, itemId: null, tagIds: [], contentKind: "original" });
    return id;
  };
  const ready = (feedbackId: string, id = shopId) => {
    const task = createB2Task(owner, { shopId: id, feedbackId, mode: "feedback" });
    return patchB2Task(owner, task.id, { revision: task.revision, action: "save_draft", draft: "谢谢您的提醒。" });
  };
  record(1, "普通一星。");
  record(2, "普通二星。");
  record(3, "普通三星。");
  record(4, "普通四星。");
  record(5, "建议改善等候体验。");
  const high = ready(record(5, "我被重复扣款了。"));
  const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
  ready(importB2Reviews(owner, shopId, [{ platform: "douyin", score: null, submitted: old, text: "无评分。" }]).feedbackId!);
  const other = store().merchant.id;
  ready(importB2Reviews(owner, other, [platform]).feedbackId!, other);
  expect(query("auto")).toMatchObject({ effectiveScores: [1, 2, 3], total: 5, pendingCount: 7, followCount: 1, outsideReadyCount: 1 });
  expect(query("outside")).toMatchObject({ total: 1, feedbacks: [{ score: null }] });
  expect(query("auto", "1").outsideReadyCount).toBe(0);
  expect(query("outside", "1")).toMatchObject({ total: 0, feedbacks: [] });
  expect(countReadyReplies(owner, { shop: shopId }, new Headers())).toBe(2);
  saveB2Preferences(owner, { shopId, version: 0, examples: [], voice: "", autoScores: [5, 1, 3] });
  expect(query("auto")).toMatchObject({ effectiveScores: [1, 3, 5], total: 4, pendingCount: 7, outsideReadyCount: 1 });
  expect(query("auto").feedbacks.map(r => r.score).sort()).toEqual([1, 3, 5, 5]);
  expect(getB2Workspace(owner, shopId).total).toBe(7);
  reviewB2Tasks(owner, { shopId, scope: "single", action: "adopt",
    items: [{ id: high.id, revision: high.revision, draftVersion: high.draftVersion }] });
  saveB2Preferences(owner, { shopId, version: 1, examples: [], voice: "", autoScores: [1, 2, 3, 4, 5] });
  expect(query("auto")).toMatchObject({ total: 5, historyCount: 1, outsideReadyCount: 1 });
  saveB2Preferences(owner, { shopId, version: 2, examples: [], voice: "", autoScores: [], autoComplaints: true });
  const tasksOnly = query("auto");
  expect(tasksOnly).toMatchObject({ effectiveScores: [], total: 1, outsideReadyCount: 1 });
  expect(tasksOnly.feedbacks.every(row => tasksOnly.tasks.some(task => task.review.id === row.id))).toBe(true);
  expect(getB2Workspace(owner, shopId, 1, "history", { scope: "outside" }))
    .toMatchObject({ total: 1, feedbacks: [{ id: high.review.id }] });
  saveB2Preferences(owner, { shopId, version: 3, examples: [], voice: "", autoDraft: false });
  expect(query("auto")).toMatchObject({ effectiveScores: null, total: 6, historyCount: 1, outsideReadyCount: 0 });
  expect(query("outside").feedbacks).toHaveLength(0);
});

it("需跟进跨历史与待处理按原评去重，保留五星投诉失败并独立于筛选与其他门店", /** 对照真实任务状态变化。 */ (): void => {
  const shop = store(), shopId = shop.merchant.id;
  recordVisit(shop.cards[0].cardId, randomUUID(), { score: 1, text: "排队久。", itemId: null, tagIds: [] });
  /** 在当前门店建立独立原评与空白任务，不调用模型。 */
  function imported(id: string, text: string) {
    const { feedbackId } = importB2Reviews(owner, shopId, [{ ...platform, platformReviewId: id, text }]);
    return createB2Task(owner, { shopId, mode: "feedback", feedbackId });
  }
  const complaint = imported("complaint", "排队太久，建议改善。");
  const running = beginB2Run(owner, complaint.id, { action: "draft", revision: complaint.revision });
  expect(getB2Workspace(owner, shopId, 1, "pending", { status: "busy" })).toMatchObject({ total: 2, followCount: 0 });
  expect(getB2Workspace(owner, shopId, 1, "pending", { status: "running" })).toMatchObject({ total: 1 });
  const failed = failB2Run(owner, running.id, running.run!.id, "稍后重试。");
  const risk = imported("risk", "五星好评，但是被重复扣款。");
  importB2Reviews(owner, store().merchant.id, [{ ...platform, text: risk.review.text }]);
  let noted = patchB2Task(owner, risk.id, { action: "set_handling", handlingStatus: "in_progress",
    revision: risk.revision, handlingNote: "正在核对账单。" });
  [noted] = reviewB2Tasks(owner, { shopId, scope: "single", action: "skip",
    items: [{ id: noted.id, revision: noted.revision, draftVersion: noted.draftVersion }] });
  expect(getB2Workspace(owner, shopId, 1, "follow", { status: "failed", scores: "5" }))
    .toMatchObject({ total: 1, pendingCount: 2, historyCount: 1, followCount: 2, feedbacks: [{ id: complaint.review.id }] });
  expect(getB2Workspace(owner, shopId, 1, "follow", { status: "skipped" }))
    .toMatchObject({ total: 1, followCount: 2, feedbacks: [{ id: noted.review.id }] });
  const retry = beginB2Run(owner, failed.id, { action: "retry", revision: failed.revision, requestId: failed.request!.id });
  expect(getB2Workspace(owner, shopId, 1, "follow", { status: "busy" })).toMatchObject({ total: 1, followCount: 2 });
  finishB2Run(owner, failed.id, retry.run!.id,
    b2DeliverySchema.parse({ canDeliver: true, draft: "谢谢您的建议。", needsHuman: false }));
  expect(getB2Workspace(owner, shopId, 1, "follow")).toMatchObject({ total: 1, followCount: 1, feedbacks: [{ id: risk.review.id }] });
  noted = patchB2Task(owner, noted.id, { action: "set_handling", handlingStatus: "resolved",
    revision: noted.revision, handlingNote: "已核对。" });
  expect(getB2Workspace(owner, shopId, 1, "follow")).toMatchObject({ total: 0, historyCount: 1 });
  patchB2Task(owner, noted.id, { action: "set_handling", handlingStatus: "pending", revision: noted.revision, handlingNote: "" });
  expect(getB2Workspace(owner, shopId, 1, "history")).toMatchObject({ total: 1, followCount: 1 });
});

it("旧版失败投诉重试后即使取消、手改、跳过也保留跟进，登记解决后可重开", /** 清除运行错误不应清除投诉。 */ (): void => {
  const shopId = store().merchant.id;
  const { feedbackId } = importB2Reviews(owner, shopId, [{ ...platform, text: "等太久，建议改进。" }]);
  const original = createB2Task(owner, { shopId, mode: "feedback", feedbackId });
  const { id } = original;
  const running = beginB2Run(owner, id, { action: "draft", revision: original.revision });
  const failed = failB2Run(owner, id, running.run!.id, "服务中断");
  withShopDb(/** 模拟尚未单独保存投诉跟进标志的历史任务。 */ (db: DatabaseSync): void => {
    db.prepare("UPDATE b2_reply_tasks SET payload=json_remove(payload,'$.failedComplaint') WHERE id=?").run(id);
  });
  expect(getB2Workspace(owner, shopId, 1, "follow").total).toBe(1);
  const retry = beginB2Run(owner, id, { action: "retry", revision: failed.revision, requestId: failed.request!.id });
  const cancelled = patchB2Task(owner, id, { action: "cancel_run", revision: retry.revision });
  expect(cancelled).toMatchObject({ runError: null, analysis: null });
  expect(getB2Workspace(owner, shopId, 1, "follow")).toMatchObject({ total: 1, followCount: 1 });
  const edited = patchB2Task(owner, id, { action: "save_draft", revision: cancelled.revision, draft: "谢谢您的建议。" });
  const [skipped] = reviewB2Tasks(owner, { shopId, scope: "single", action: "skip",
    items: [{ id, revision: edited.revision, draftVersion: edited.draftVersion }] });
  expect(getB2Workspace(owner, shopId, 1, "follow", { status: "skipped" })).toMatchObject({ total: 1, followCount: 1 });
  const resolved = patchB2Task(owner, id, { action: "set_handling", revision: skipped.revision,
    handlingStatus: "resolved", handlingNote: "已核对排队记录。" });
  expect(getB2Workspace(owner, shopId, 1, "follow").total).toBe(0);
  patchB2Task(owner, id, { action: "set_handling", revision: resolved.revision, handlingStatus: "pending", handlingNote: "" });
  expect(getB2Workspace(owner, shopId, 1, "follow")).toMatchObject({ total: 1, historyCount: 1 });
});

it("投诉失租后批量重试保留跟进，迟到的核实要求不写入，交付后才退出", /** 批次接管和手动重试遵循相同的跟进条件。 */ (): void => {
  vi.useFakeTimers();
  const shopId = store().merchant.id;
  const { feedbackId } = importB2Reviews(owner, shopId, [{ ...platform, text: "等太久，建议改进。" }]);
  const original = createB2Task(owner, { shopId, mode: "feedback", feedbackId });
  const { id } = original;
  const running = beginB2Run(owner, id, { action: "draft", revision: original.revision });
  vi.advanceTimersByTime(B2_RUN_LEASE_MS + 1);
  const failed = failB2Run(owner, id, running.run!.id, "迟到的失败", /** 已经失租，不应使用核实标记。 */ () => []);
  expect(failed.analysis).toBeNull();
  applyB2Batch(owner, { shopId, action: "draft",
    items: [{ feedbackId, task: { id, revision: failed.revision, draftVersion: failed.draftVersion } }] });
  expect(getB2Workspace(owner, shopId, 1, "follow", { status: "queued" })).toMatchObject({ total: 1, followCount: 1 });
  const claim = claimB2Draft()!;
  expect(claim.task.analysis).toBeNull();
  expect(getB2Workspace(owner, shopId, 1, "follow", { status: "running" })).toMatchObject({ total: 1, followCount: 1 });
  finishB2Run(owner, id, claim.runId, b2DeliverySchema.parse({ canDeliver: true, draft: "谢谢您的建议。", needsHuman: false }));
  expect(getB2Workspace(owner, shopId, 1, "follow")).toMatchObject({ total: 0, followCount: 0 });
});
