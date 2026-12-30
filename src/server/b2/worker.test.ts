// @vitest-environment node
/** B2 后台起草通过真实门店事务、SQLite 租约与任务完成接口验证，只替换生成服务。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { b2CanBatch, b2ReviewFlag, b2Status } from "@/domain/b2/schema";
import type { ShopConfig } from "@/domain/shops";
import { recordVisit } from "@/server/shops/activity";
import { createShop, saveShop } from "@/server/shops/store";
import { reviewReady } from "../../../test/fixtures/review";
import type { B2GenerationInput } from "./context";
import { b2DeliverySchema, type B2Delivery } from "./delivery";
import { B2GenerationError, generateB2Reply } from "./generate";
import { applyB2Batch, getB2BatchProgress } from "./batch";
import { claimB2Draft, releaseB2Draft } from "./queue";
import {
  B2_RUN_LEASE_MS, beginB2Run, failB2Run, finishB2Run, getB2GenerationContext, getB2Task, getB2Workspace,
  patchB2Task, saveB2Preferences,
} from "./repository";
import { advanceB2Draft } from "./worker";

vi.mock(import("./generate"),
  /** 保留真实错误类型，便于区分临时故障与模型拒绝交稿。 */
  async (original): Promise<typeof import("./generate")> => ({
    ...await original(), generateB2Reply: vi.fn<typeof generateB2Reply>(),
  }),
);

let directory: string;
const answer = b2DeliverySchema.parse({ needsHuman: false, draft: "让您等了这么久，实在抱歉。" });

beforeEach(/** 每例使用独立数据库和可控时钟。 */ (): void => {
  directory = mkdtempSync(join(tmpdir(), "b2-queue-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("B2_LLM_API_KEY", "fixture");
  vi.useFakeTimers();
  vi.mocked(generateB2Reply).mockReset().mockResolvedValue(answer);
});

afterEach(/** 回收本例的配置和临时库。 */ (): void => {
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

it("自动起草在到期时立即失去读写权，迟到的释放不能消耗重领机会",
  /** 先不重领检查截止点，再由新执行者接管。旧请求的成功与失败均不能改变任务。 */
  (): void => {
    submit(shop());
    const first = claimB2Draft();
    if (!first?.task.automation) throw new Error("应已领取首次自动任务");
    const { owner, task, runId } = first;
    const context = getB2GenerationContext(owner, task);
    vi.advanceTimersByTime(B2_RUN_LEASE_MS - 1);
    expect(context.isActive()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(context.isActive()).toBe(false);
    expect(/** 过期后无法继续读取历史。 */ (): void => { context.readExamples({ limit: 1 }); }).toThrow(/更新/);
    expect(/** 不能凭旧快照重取生成资料。 */ (): B2GenerationInput => getB2GenerationContext(owner, task)).toThrow(/更新/);
    expect(/** 在重领前也不能写回。 */ (): void => { finishB2Run(owner, task.id, runId, answer); }).toThrow(/未覆盖/);
    releaseB2Draft(first, "超时后到达的临时失败", true);
    releaseB2Draft(first, "超时后到达的永久失败", false);
    expect(getB2Task(owner, task.id)).toEqual(task);
    const next = claimB2Draft();
    if (!next) throw new Error("超时后应可立即重领");
    expect(next.task.automation?.attempts).toBe(2);
    expect(next.runId).not.toBe(runId);
    releaseB2Draft(first, "旧请求释放", false);
    expect(getB2Task(owner, task.id)).toEqual(next.task);
    expect(finishB2Run(owner, task.id, next.runId, answer).draft).toBe(answer.draft);
  },
);

it("手动改写过期后保留商家输入，旧请求不能改写恢复提示或覆盖新运行",
  /** 人工接管后不再用自动队列的截止时间，过期凭证不能读取模型资料。 */
  (): void => {
    submit(shop());
    const claim = claimB2Draft();
    if (!claim) throw new Error("应已领取首次自动任务");
    const { owner, task } = claim;
    vi.advanceTimersByTime(1000);
    const running = beginB2Run(owner, task.id, { action: "revise", revision: task.revision, message: "请简短一点。" });
    const context = getB2GenerationContext(owner, running);
    vi.advanceTimersByTime(B2_RUN_LEASE_MS - 1);
    expect(context.isActive()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(context.isActive()).toBe(false);
    const recovered = failB2Run(owner, task.id, context.runId, "供应商迟到的错误");
    expect(recovered.runError).toContain("上次生成未能完成");
    expect(recovered.messages).toMatchObject([{ content: "请简短一点。" }, { content: recovered.runError }]);
    expect(/** 无运行凭证的任务不能读取生成资料。 */ (): void => {
      getB2GenerationContext(owner, recovered);
    }).toThrow(/启动/);
    const next = beginB2Run(owner, task.id, { action: "retry", revision: recovered.revision, requestId: recovered.request?.id });
    expect(failB2Run(owner, task.id, context.runId, "又一个旧错误")).toEqual(next);
  },
);

it("关闭自动起草主动中止模型请求，迟到的失败不退避或追加错误消息",
  /** 模型保持等待直到数据库撤权触发信号，避免只验证最终写入保护。 */
  async (): Promise<void> => {
    const store = shop();
    submit(store);
    vi.mocked(generateB2Reply).mockImplementationOnce(
      /** 通过标准取消信号模拟仍在等待供应商响应的请求。 */
      async ({ signal }: B2GenerationInput): Promise<B2Delivery> => {
        if (!signal) throw new Error("生成器需要取消信号");
        await new Promise<void>(
          /** 接到中止事件后才允许这一轮生成返回。 */
          (resolve: () => void): void => signal.addEventListener("abort", resolve, { once: true }),
        );
        throw new B2GenerationError("cancelled");
      },
    );
    const pending = advanceB2Draft();
    const shopId = store.merchant.id;
    saveB2Preferences("owner", { shopId, version: 0, voice: "", examples: [], autoDraft: false });
    await vi.advanceTimersByTimeAsync(1600);
    expect(await pending).toBe(true);
    expect(getB2Workspace("owner", shopId).tasks[0]).toMatchObject({ run: null, automation: null, draft: "", messages: [] });
    expect(await advanceB2Draft()).toBe(false);
  },
);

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

it.each(["model_timeout", "model_transient"] as const)("遇到 %s 只退避两次，达到次数上限转为可手动重试",
  /** 逐毫秒核对两个退避边界和三次上限。 */
  async (code: B2GenerationError["code"]): Promise<void> => {
    const store = shop();
    submit(store);
    vi.mocked(generateB2Reply).mockRejectedValue(new B2GenerationError(code));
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

it("拒绝凭据、资料异常、非法提交和明确拒稿均不自动重试", /** 只有首轮允许领取，失败不能补造正文。 */ async (): Promise<void> => {
  const store = shop();
  const errors = ["model_auth", "model_unavailable", "instructions_unavailable", "material_unavailable", "invalid_reply", "reply_declined"] as const;
  for (const code of errors) {
    vi.mocked(generateB2Reply).mockRejectedValueOnce(new B2GenerationError(code));
    submit(store);
    expect(await advanceB2Draft()).toBe(true);
    vi.advanceTimersByTime(300000);
    expect(await advanceB2Draft()).toBe(false);
  }
  expect(generateB2Reply).toHaveBeenCalledTimes(errors.length);
  for (const task of getB2Workspace("owner", store.merchant.id).tasks) {
    expect(task.draft).toBe("");
    expect(b2Status(task)).toBe("failed");
  }
});

it("后台未知异常只记录一次故障位置，保留失败状态且不重试",
  /** 故障消息即使有多行也不能出现在运行日志或商家可见的失败回执中。 */
  async (): Promise<void> => {
    const store = shop();
    submit(store);
    const warn = vi.spyOn(console, "warn");
    const hidden = "私有门店资料";
    vi.mocked(generateB2Reply).mockRejectedValueOnce(new Error("读取错误\n    at " + hidden));
    try {
      expect(await advanceB2Draft()).toBe(true);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0][1]).toContain('"outcome":"internal_error"');
      expect(warn.mock.calls[0][1]).toContain("worker.test.ts");
      expect(warn.mock.calls[0][1]).not.toContain(hidden);
      const [task] = getB2Workspace("owner", store.merchant.id).tasks;
      expect(b2Status(task)).toBe("failed");
      expect(task.runError).not.toContain(hidden);
      vi.advanceTimersByTime(300000);
      expect(await advanceB2Draft()).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
