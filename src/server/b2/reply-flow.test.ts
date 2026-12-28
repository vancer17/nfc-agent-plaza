// @vitest-environment node
/**
 * B2 三条起草入口的集成基线。仅替换外部模型，真实会话、门店、SDK 工具循环、
 * SQLite 租约与独立审校共同决定可见的正文、批次结果和审核资格。
 */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { POST as batch } from "@/app/api/b2/batch/route";
import { POST as review } from "@/app/api/b2/review/route";
import { POST as send } from "@/app/api/b2/tasks/[id]/messages/route";
import { B2_PAGE_SIZE, b2CanBatch, type B2Message, type B2SendMessage, type B2Task } from "@/domain/b2/schema";
import { recordVisit } from "@/server/shops/activity";
import { b2Post, openB2Shop, registerB2Merchant, setupB2Baseline, type B2Merchant } from "@/test/b2-baseline";
import type { ToolCall as Call } from "../../../e2e/b2-provider.mjs";
import { getB2BatchProgress } from "./batch";
import { B2_RUN_LEASE_MS, createB2Task, getB2Task, getB2Workspace, importB2Reviews, patchB2Task } from "./repository";
import { advanceB2Draft } from "./worker";

/** 故意让候选稿包含未经授权的承诺，便于识别错误写回。 */
const candidate: Call = { name: "submitReply", input: { draft: "我们已安排专人联系您。" } };

/** 独立审校返回与候选不同的正文，便于核对实际交付版本。 */
function reviewed(draft: string | null, needsHuman = false): Call {
  return { name: "submitReviewedDraft", input: { draft, canDeliver: draft !== null, needsHuman } };
}

/** 提取供应商实际收到的各条消息，检查工具回填与资料边界。 */
const messages = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) });

/** 从供应商收到的业务资料提取商家表达，分别验证起草与独立审校的输入。 */
function merchantInput(body: string): unknown {
  const user = messages.parse(JSON.parse(body)).messages.find(
    /** 排除系统指令、模型回复和工具回执。 */ (entry): boolean => entry.role === "user",
  );
  const [part] = z.tuple([z.object({ type: z.literal("text"), text: z.string() })]).parse(user?.content);
  const input = z.record(z.string(), z.unknown()).parse(JSON.parse(part.text));
  return input.商家表达 ?? input.merchantConversation;
}

/** 按用例提供的回执模拟模型，按需留存出站正文供权限检查。 */
function scriptedMerchant(script: Call[], requests?: string[]): Promise<B2Merchant> {
  return setupB2Baseline(
    /** 每次 SDK 请求只消耗一条回执，额外请求按供应商故障处理。 */
    (body: string): Call | null => {
      requests?.push(body);
      return script.shift() ?? null;
    },
  );
}

it.each([
  ["审校拒稿", reviewed(null)],
  ["审校遗漏核实判定", { name: "submitReviewedDraft", input: { canDeliver: true, draft: "漏标的新稿。" } }],
] as const)("单条平台改写只允许本店经营者操作，%s保留旧稿，重试仅写入审校稿",
  /** 平台编号和店内资料在所有外发请求中均不可见。 */
  async (_reason: string, deniedReview: Call): Promise<void> => {
    const final = "找座位让你等了，真不好意思。";
    const script = [candidate, deniedReview, candidate, reviewed(final)];
    const requests: string[] = [];
    const { owner, cookie } = await scriptedMerchant(script, requests);
    const other = await registerB2Merchant("b2-other");
    const shop = openB2Shop(owner);
    const shopId = shop.merchant.id;
    recordVisit(shop.cards[0].cardId, randomUUID(), { text: "店内专属暗号青瓷", score: 5, itemId: null, tagIds: [] });
    const imported = importB2Reviews(owner, shopId, [{
      platform: "meituan", score: null, text: "等了好久才有座位。", platformReviewId: "private-platform-ref",
      originalUrl: "https://i.meituan.com/review/private-platform-ref",
    }]);
    expect(await advanceB2Draft()).toBe(false);
    const task = createB2Task(owner, { shopId, mode: "feedback", feedbackId: imported.feedbackId });
    const { id } = task;
    const saved = patchB2Task(owner, id, { action: "save_draft", revision: task.revision, draft: "让您等了。" });
    const path = "tasks/" + id + "/messages";
    const context = { params: Promise.resolve({ id }) };
    const input = { action: "revise", revision: saved.revision, message: "把称呼改成你。" };
    expect((await send(b2Post("", path, input), context)).status).toBe(401);
    expect((await send(b2Post(other.cookie, path, input), context)).status).toBe(404);
    const foreign = b2Post(cookie, path, input);
    foreign.headers.set("origin", "https://other.invalid");
    expect((await send(foreign, context)).status).toBe(403);
    expect(requests).toHaveLength(0);

    const denied = await send(b2Post(cookie, path, input), context);
    expect(denied.status).toBe(502);
    const failed = getB2Task(owner, id);
    expect(failed).toMatchObject({ draft: saved.draft, draftVersion: saved.draftVersion, run: null });
    if (!failed.request || !("messageId" in failed.request)) throw new Error("失败时应保留本轮商家消息引用");
    const { messageId, id: requestId } = failed.request;
    expect(failed.messages).toContainEqual(expect.objectContaining({ id: messageId, role: "user", source: "merchant", content: input.message }));
    expect(b2CanBatch(failed)).toBe(false);

    const retry: B2SendMessage = { action: "retry", revision: failed.revision, requestId };
    expect((await send(b2Post(cookie, path, { ...retry, requestId: randomUUID() }), context)).status).toBe(409);
    expect(requests).toHaveLength(2);
    const [first, second] = await Promise.all([send(b2Post(cookie, path, retry), context), send(b2Post(cookie, path, retry), context)]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const delivered = getB2Task(owner, id);
    expect(delivered).toMatchObject({
      draft: final, draftVersion: saved.draftVersion + 1, runError: null, decision: null, manuallyRepliedAt: null,
    });
    expect(delivered.request).toBeNull();
    const merchant = delivered.messages.filter(/** 重试与双击不应重复写入原话。 */ (item: B2Message): boolean => item.role === "user");
    expect(merchant).toMatchObject([{ id: messageId, content: input.message }]);
    expect(script).toHaveLength(0);
    expect(requests).toHaveLength(4);
    for (const body of requests) {
      expect(body).toContain(task.review.text);
      expect(merchantInput(body)).toEqual({ action: "revise", currentInput: input.message, history: [] });
      expect(body).not.toContain(messageId);
      expect(body).not.toContain(requestId);
      expect(body).not.toMatch(/店内专属暗号青瓷|private-platform-ref|i\.meituan\.com/);
    }
  },
);

it("详情起草、输入改写、快捷改写和重试分别保留商家的实际意图",
  /** 前一次补充在后续快捷改写中只作为历史，按钮和重试都不增加商家发言。 */
  async (): Promise<void> => {
    const script: Call[] = [];
    const requests: string[] = [];
    const { owner, cookie } = await scriptedMerchant(script, requests);
    const shop = openB2Shop(owner);
    const feedbackId = randomUUID();
    recordVisit(shop.cards[0].cardId, feedbackId, { score: 5, text: "喜欢这里的窗边座位。", itemId: null, tagIds: [] });
    const initial = createB2Task(owner, { shopId: shop.merchant.id, mode: "feedback", feedbackId });
    const { id } = initial;
    /** 每个操作都通过真实消息接口，核对两阶段的商家材料并回读权威任务。 */
    async function apply(command: B2SendMessage, draft: string | null, expected: object): Promise<B2Task> {
      script.push(candidate, reviewed(draft));
      const response = await send(b2Post(cookie, "tasks/" + id + "/messages", command), { params: Promise.resolve({ id }) });
      expect(response.status).toBe(draft === null ? 502 : 200);
      expect(requests.splice(0).map(merchantInput)).toEqual([expected, expected]);
      return getB2Task(owner, id);
    }
    const first = await apply({ action: "draft", revision: initial.revision }, "谢谢您喜欢这里。", { action: "draft", history: [] });
    expect(first.messages).toEqual([]);
    const message = "请保留窗边座位。";
    const saved = await apply({ action: "revise", revision: first.revision, message }, "谢谢您喜欢我们的窗边座位。",
      { action: "revise", history: [], currentInput: message });
    const shorten = { action: "revise", shortcut: "shorten", history: [message] };
    const failed = await apply({ action: "revise", revision: saved.revision, shortcut: "shorten" }, null, shorten);
    if (!failed.request) throw new Error("快捷改写失败时应保留可重试的操作");
    const shorter = await apply({ action: "retry", revision: failed.revision, requestId: failed.request.id }, "谢谢喜欢窗边座位。", shorten);
    const final = await apply({ action: "revise", revision: shorter.revision, shortcut: "rephrase" }, "窗边座位合你心意就好。",
      { action: "revise", shortcut: "rephrase", history: [message] });
    expect(final.request).toBeNull();
    expect(final.messages.filter(/** 仅统计真实输入。 */ (entry: B2Message): boolean => entry.role === "user"))
      .toMatchObject([{ content: message, source: "merchant" }]);
  },
);

it("后台模型请求资料时租约到期，旧执行者不能发出续答或审校请求",
  /** 仅推进业务时钟，回环 HTTP 与 SDK 使用真实异步流程，重领后才能重新交稿。 */
  async (): Promise<void> => {
    const final = "耽误你点单了，很抱歉。";
    const script = [{ name: "getStoreReplyContext", input: { terms: [] } }, candidate, reviewed(final)];
    const { owner } = await setupB2Baseline(
      /** 在首个响应到达之前让队列到期，此时尚未发生重领。 */
      (): Call | null => {
        if (script.length === 3) vi.setSystemTime(Date.now() + B2_RUN_LEASE_MS);
        return script.shift() ?? null;
      },
    );
    const shop = openB2Shop(owner);
    const shopId = shop.merchant.id;
    const feedbackId = randomUUID();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      recordVisit(shop.cards[0].cardId, feedbackId, { score: 2, text: "点菜等了很久。", itemId: null, tagIds: [] });
      const task = createB2Task(owner, { shopId, mode: "feedback", feedbackId });
      expect(await advanceB2Draft()).toBe(true);
      expect(script).toHaveLength(2);
      expect(getB2Task(owner, task.id)).toMatchObject({
        draft: "", automation: { attempts: 1 }, runError: null, messages: [],
      });
      expect(await advanceB2Draft()).toBe(true);
      expect(script).toHaveLength(0);
      expect(getB2Task(owner, task.id)).toMatchObject({ draft: final, draftVersion: 1, run: null, automation: null });
    } finally {
      vi.useRealTimers();
    }
  },
);

it("到店反馈重复提交只自动起草一次，同店工具回填后审校可独立阻止批量采用",
  /** 以原文和最终稿都没有本地风险词的争议验证人工核实标记。 */
  async (): Promise<void> => {
    const final = "预订座位的事给你添麻烦了，实在抱歉。";
    const script = [{ name: "getStoreReplyContext", input: { terms: [] } }, candidate, reviewed(final, true)];
    const requests: string[] = [];
    const { owner, cookie } = await scriptedMerchant(script, requests);
    const shop = openB2Shop(owner, "青禾南店");
    openB2Shop(owner, "未授权北店");
    const shopId = shop.merchant.id;
    const visit = randomUUID();
    const feedback = { text: "我订了包间，但到店说只订了大厅座位。", score: 1, itemId: null, tagIds: [] };
    recordVisit(shop.cards[0].cardId, visit, feedback);
    recordVisit(shop.cards[0].cardId, visit, feedback);
    expect(await advanceB2Draft()).toBe(true);
    recordVisit(shop.cards[0].cardId, visit, feedback);
    expect(await advanceB2Draft()).toBe(false);
    expect(script).toHaveLength(0);
    // 只在工具回执中检查门店名，避免把初始指令当成查询证据。
    const returned: string[] = [];
    for (const body of requests) {
      expect(merchantInput(body)).toEqual({ action: "draft", history: [] });
      for (const entry of messages.parse(JSON.parse(body)).messages) {
        if (entry.role === "tool") returned.push(JSON.stringify(entry.content));
      }
    }
    expect(returned.join("")).toContain(shop.merchant.name);
    expect(requests.join("")).not.toContain("未授权北店");
    const task = createB2Task(owner, { shopId, mode: "feedback", feedbackId: visit });
    expect(task).toMatchObject({ draft: final, analysis: { needsHuman: true }, automation: null, messages: [] });
    expect(b2CanBatch(task)).toBe(false);
    const { id, revision, draftVersion } = task;
    const blocked = await review(b2Post(cookie, "review", {
      shopId, action: "adopt", scope: "batch", items: [{ id, revision, draftVersion }],
    }));
    expect(blocked.status).toBe(409);
    expect(getB2Task(owner, id).decision).toBeNull();
  },
);

it("同店满页批次经后台逐条交付，拒稿项可重试，旧批次结果和其他草稿不变",
  /** 显式推进执行器，计时包含排队写入和逐条落库，不包含进程扫描等待。 */
  async (): Promise<void> => {
    const script: Call[] = [];
    const final = "谢谢你喜欢这里的座位。";
    const { owner, cookie } = await scriptedMerchant(script);
    const shop = openB2Shop(owner);
    const shopId = shop.merchant.id;
    const items = [];
    for (let index = 0; index < B2_PAGE_SIZE; index++) {
      const feedbackId = randomUUID();
      recordVisit(shop.cards[0].cardId, feedbackId, { score: 5, text: "座位挺舒服的。", itemId: null, tagIds: [] });
      items.push({ feedbackId });
      script.push(candidate, reviewed(index === 0 ? null : final));
    }
    const started = performance.now();
    const response = await batch(b2Post(cookie, "batch", { shopId, action: "draft", items }));
    expect(response.status).toBe(200);
    const { batchId } = z.object({ batchId: z.uuid() }).parse(await response.json());
    for (let index = 0; index < items.length; index++) expect(await advanceB2Draft()).toBe(true);
    const progress = getB2BatchProgress(owner, { shopId, batchId });
    console.info("[B2] 回环批次", { total: progress.total, ready: progress.ready, durationMs: Math.round(performance.now() - started) });
    expect(progress).toMatchObject({ ready: B2_PAGE_SIZE - 1, failed: 1, queued: 0, running: 0 });
    expect(progress.retryItems).toHaveLength(1);
    expect(script).toHaveLength(0);

    script.push(candidate, reviewed(final));
    const retry = await batch(b2Post(cookie, "batch", { shopId, action: "draft", items: progress.retryItems }));
    expect(retry.status).toBe(200);
    expect(await advanceB2Draft()).toBe(true);
    expect(await advanceB2Draft()).toBe(false);
    expect(script).toHaveLength(0);
    expect(getB2BatchProgress(owner, { shopId, batchId })).toMatchObject({ ready: progress.ready, failed: 1 });
    const tasks = getB2Workspace(owner, shopId).tasks;
    expect(tasks).toHaveLength(B2_PAGE_SIZE);
    for (const task of tasks) {
      expect(task).toMatchObject({ draft: final, draftVersion: 1, decision: null, manuallyRepliedAt: null });
    }
  },
  15000,
);
