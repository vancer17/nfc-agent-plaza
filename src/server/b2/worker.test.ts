// @vitest-environment node
/** B2 后台起草通过真实门店事务、SQLite 租约与任务完成接口验证，只替换生成服务。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { b2CanBatch, b2ReviewFlag, b2Status, type B2GenerationResult } from "@/domain/b2/schema";
import type { ShopConfig } from "@/domain/shops";
import { recordVisit } from "@/server/shops/activity";
import { createShop, saveShop } from "@/server/shops/store";
import { reviewReady } from "../../../test/fixtures/review";
import { B2GenerationError, generateB2Reply } from "./generate";
import { applyB2Batch, getB2BatchProgress } from "./batch";
import { claimB2Draft, releaseB2Draft } from "./queue";
import {
  B2_RUN_LEASE_MS, finishB2Run, getB2Task, getB2Workspace, patchB2Task, saveB2Preferences,
} from "./repository";
import { advanceB2Draft } from "./worker";

vi.mock("./generate", /** 保留真实错误类型，便于区分临时失败与审校失败。 */ async original => ({
  ...await original<typeof import("./generate")>(), generateB2Reply: vi.fn(),
}));

let directory: string;
const answer: B2GenerationResult = { draft: "让您等了这么久，实在抱歉。", questions: [], analysis: null, message: "" };

beforeEach(/** 每例使用独立数据库和可控时钟。 */ () => {
  directory = mkdtempSync(join(tmpdir(), "b2-queue-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("B2_LLM_API_KEY", "fixture");
  vi.useFakeTimers();
  vi.mocked(generateB2Reply).mockReset().mockResolvedValue(answer);
});

afterEach(/** 回收本例的配置和临时库。 */ () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

/** 保存实际开放评价的门店。 */
function shop(name = "青禾小馆"): ShopConfig {
  const initial = createShop("owner", { name, category: "restaurant" });
  return saveShop("owner", initial.merchant.id, reviewReady({ ...initial, status: "active", enabledApps: ["a1"] }));
}

/** 复用访问编号模拟客户端重发。 */
function submit(store: ShopConfig, visit = randomUUID()): void {
  recordVisit(store.cards[0].cardId, visit, { score: 2, text: "等了好久才上菜。", itemId: null, tagIds: [] });
}

it("无工作台访问也能起草，顾客重试及高分评价不会重复调用模型", async () => {
  const store = shop(), visit = randomUUID();
  submit(store, visit);
  submit(store, visit);
  recordVisit(store.cards[0].cardId, randomUUID(), {
    score: 5, text: "座位舒适。", tagIds: [store.facts.find(fact => fact.enabled)!.id], itemId: null,
  });
  expect(await advanceB2Draft()).toBe(true);
  submit(store, visit);
  expect(await advanceB2Draft()).toBe(false);
  expect(generateB2Reply).toHaveBeenCalledTimes(1);
  const list = getB2Workspace("owner", store.merchant.id);
  expect(list.tasks).toHaveLength(1);
  const task = list.tasks[0];
  expect(task).toMatchObject({ draft: answer.draft, decision: null, manuallyRepliedAt: null, handlingStatus: "pending", messages: [] });
  expect(b2CanBatch(task)).toBe(true);
  for (const text of ["扫码付了两次钱", "重复扣款", "吃完后有人过敏", "前台威胁我"]) {
    const risk = { ...task, review: { ...task.review, text } };
    expect(b2ReviewFlag(risk)).toBeTruthy();
    expect(b2CanBatch(risk)).toBe(false);
  }
  expect(b2CanBatch({ ...task, draft: "我们保证下次不再发生。" })).toBe(false);
});

it("关闭期间的首次提交和再次开启后的重发均不会被补跑", async () => {
  const store = shop(), visit = randomUUID();
  const data = { shopId: store.merchant.id, voice: "", examples: [] };
  saveB2Preferences("owner", { ...data, version: 0, autoDraft: false });
  submit(store, visit);
  saveB2Preferences("owner", { ...data, version: 1, autoDraft: true });
  submit(store, visit);
  expect(await advanceB2Draft()).toBe(false);
  expect(getB2Workspace("owner", data.shopId)).toMatchObject({ pendingCount: 1, tasks: [] });
  submit(store);
  expect(await advanceB2Draft()).toBe(true);
  expect(generateB2Reply).toHaveBeenCalledTimes(1);
});

it("商家取消批次后主动中止仍在进行的模型请求，不保留错误也不重试", async () => {
  const store = shop(), shopId = store.merchant.id, feedbackId = randomUUID();
  recordVisit(store.cards[0].cardId, feedbackId, { score: 5, text: "态度很好。", itemId: null, tagIds: [] });
  const { batchId } = applyB2Batch("owner", { shopId, action: "draft", items: [{ feedbackId }] });
  vi.mocked(generateB2Reply).mockImplementationOnce(({ signal }) => new Promise((_, reject) => {
    signal!.addEventListener("abort", () => reject(new B2GenerationError("cancelled")), { once: true });
  }));
  const pending = advanceB2Draft();
  expect(getB2BatchProgress("owner", { shopId, batchId }).running).toBe(1);
  applyB2Batch("owner", { shopId, action: "cancel", batchId });
  await vi.advanceTimersByTimeAsync(1600);
  expect(await pending).toBe(true);
  expect(vi.mocked(generateB2Reply).mock.calls[0][0].signal?.aborted).toBe(true);
  expect(getB2Workspace("owner", shopId).tasks[0]).toMatchObject({ runError: null, run: null, automation: null });
  expect(await advanceB2Draft()).toBe(false);
});

it("不同执行器共享并发上限，同店串行，超时重领后拒绝旧租约", () => {
  const store = shop();
  submit(store);
  submit(store);
  submit(shop("北店"));
  submit(shop("南店"));
  const first = claimB2Draft()!, second = claimB2Draft()!;
  expect(first.task.shopId).not.toBe(second.task.shopId);
  expect(claimB2Draft()).toBeNull();
  finishB2Run(second.owner, second.task.id, second.runId, answer);
  const third = claimB2Draft()!;
  expect(third.task.shopId).not.toBe(first.task.shopId);
  finishB2Run(third.owner, third.task.id, third.runId, answer);
  expect(claimB2Draft()).toBeNull();
  vi.advanceTimersByTime(B2_RUN_LEASE_MS + 1);
  const queued = claimB2Draft()!;
  expect(queued.task.id).not.toBe(first.task.id);
  finishB2Run(queued.owner, queued.task.id, queued.runId, answer);
  const recovered = claimB2Draft()!;
  expect(recovered.task.id).toBe(first.task.id);
  expect(recovered.task.automation?.attempts).toBe(2);
  releaseB2Draft(first, "旧错误", false);
  expect(() => finishB2Run(first.owner, first.task.id, first.runId, answer)).toThrow("未覆盖");
  const revised = patchB2Task("owner", recovered.task.id, {
    action: "save_draft", revision: recovered.task.revision, draft: "商家人工修改。",
  });
  expect(() => finishB2Run("owner", revised.id, recovered.runId, answer)).toThrow("未覆盖");
  expect(getB2Task("owner", revised.id)).toEqual(revised);
});

it("临时故障只退避两次，达到次数上限转为可手动重试", async () => {
  const store = shop();
  submit(store);
  vi.mocked(generateB2Reply).mockRejectedValue(new B2GenerationError("model_timeout"));
  for (const delay of [5000, 10000]) {
    expect(await advanceB2Draft()).toBe(true);
    vi.advanceTimersByTime(delay - 1);
    expect(await advanceB2Draft()).toBe(false);
    vi.advanceTimersByTime(1);
  }
  expect(await advanceB2Draft()).toBe(true);
  vi.advanceTimersByTime(300000);
  expect(await advanceB2Draft()).toBe(false);
  expect(generateB2Reply).toHaveBeenCalledTimes(3);
  expect(b2Status(getB2Workspace("owner", store.merchant.id).tasks[0])).toBe("failed");
});

it("缺少密钥和审校拒绝都不会重试，不补造正文", async () => {
  const store = shop();
  vi.stubEnv("B2_LLM_API_KEY", "");
  vi.stubEnv("ALIBABA_API_KEY", "");
  submit(store);
  expect(await advanceB2Draft()).toBe(true);
  expect(generateB2Reply).not.toHaveBeenCalled();
  vi.stubEnv("B2_LLM_API_KEY", "fixture");
  vi.mocked(generateB2Reply).mockRejectedValue(new B2GenerationError("invalid_reply"));
  submit(store);
  expect(await advanceB2Draft()).toBe(true);
  vi.advanceTimersByTime(300000);
  expect(await advanceB2Draft()).toBe(false);
  for (const task of getB2Workspace("owner", store.merchant.id).tasks) {
    expect(task.draft).toBe("");
    expect(b2Status(task)).toBe("failed");
  }
});
