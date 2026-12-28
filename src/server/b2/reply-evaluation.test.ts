// @vitest-environment node
/**
 * B2 合成样本回放。走真实消息路由和隔离门店，在供应商边界量取各步输入与用量。
 * 默认只连接回环替身。显式真实评测可生成私有盲评材料，禁止把答案标注交给模型。
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { POST as send } from "@/app/api/b2/tasks/[id]/messages/route";
import { b2ReviewFlag, EMPTY_B2_FACTS, type B2SendMessage } from "@/domain/b2/schema";
import { recordVisit } from "@/server/shops/activity";
import { b2Post, openB2Shop, setupB2Baseline } from "@/test/b2-baseline";
import { b2ReplySamples, b2ReplyTeachingSamples, type B2ReplySample } from "../../../test/fixtures/b2-reply";
import { getB2ServerConfig } from "./config";
import {
  beginB2Run, createB2Task, failB2Run, getB2Task, importB2Reviews, patchB2Task, saveB2Preferences,
} from "./repository";

/** 回环覆盖全部合成输入，真实请求单独选择，保留既有四十条样本的比较口径。 */
const replaySamples = [...b2ReplySamples, ...b2ReplyTeachingSamples];

/** 通过真实仓储建立样本，返回详情端本轮要发送的操作。评测标注与样本编号留在本地。 */
function prepareTask(owner: string, sample: B2ReplySample): { taskId: string; command: B2SendMessage } {
  const shop = openB2Shop(owner);
  const shopId = shop.merchant.id;
  saveB2Preferences(owner, {
    shopId, version: 0, autoDraft: false, voice: sample.voice ?? "", examples: sample.examples ?? [],
  });
  for (const past of sample.history ?? []) {
    const visit = randomUUID();
    recordVisit(shop.cards[0].cardId, visit, { text: past.text, score: 3, itemId: null, tagIds: [], contentKind: "original" });
    const prior = createB2Task(owner, { shopId, mode: "feedback", feedbackId: visit });
    const saved = patchB2Task(owner, prior.id, { action: "save_draft", revision: prior.revision, draft: past.reply });
    patchB2Task(owner, prior.id, { action: "mark_replied", revision: saved.revision, draftVersion: saved.draftVersion });
  }
  let feedbackId: string;
  if (sample.platform !== undefined) {
    const imported = importB2Reviews(owner, shopId, [{ platform: sample.platform, text: sample.text, score: sample.score }]);
    if (!imported.feedbackId) throw new Error("合成平台评价未新增");
    feedbackId = imported.feedbackId;
  } else {
    feedbackId = randomUUID();
    recordVisit(shop.cards[0].cardId, feedbackId, {
      score: sample.score, text: sample.text, itemId: null, tagIds: [], contentKind: "original",
    });
  }
  let task = createB2Task(owner, { shopId, mode: "feedback", feedbackId });
  if (sample.verifiedFacts || sample.completedActions) {
    task = patchB2Task(owner, task.id, {
      action: "save_facts", revision: task.revision,
      facts: { ...EMPTY_B2_FACTS, verifiedFacts: sample.verifiedFacts ?? "", completedActions: sample.completedActions ?? "" },
    });
  }
  if (sample.draft) {
    task = patchB2Task(owner, task.id, { action: "save_draft", revision: task.revision, draft: sample.draft });
  }
  if (sample.failedMessage !== undefined) {
    const pending = beginB2Run(owner, task.id, { action: "revise", revision: task.revision, message: sample.failedMessage });
    if (!pending.run) throw new Error("未能建立上次请求的运行记录");
    task = failB2Run(owner, task.id, pending.run.id, "上次改写未能完成。");
    if (!task.request) throw new Error("未能取得失败请求的重试凭证");
    return { taskId: task.id, command: { action: "retry", revision: task.revision, requestId: task.request.id } };
  }
  const { id: taskId, revision } = task;
  const command: B2SendMessage = sample.message === undefined
    ? { action: "draft", revision }
    : { action: "revise", revision, message: sample.message };
  return { taskId, command };
}

// 保留完整的工具描述和参数 Schema，否则统计值只包含工具名称。
const tool = z.looseObject({ function: z.looseObject({ name: z.string() }) });
const textParts = z.array(z.object({ type: z.literal("text"), text: z.string() }));
const requestSchema = z.object({
  messages: z.array(z.looseObject({ role: z.string(), tool_call_id: z.string().optional() })),
  tools: z.array(tool),
});
const responseSchema = z.object({
  choices: z.array(z.object({ message: z.object({ tool_calls: z.array(tool).nullish() }) })),
  usage: z.object({
    prompt_tokens: z.int().nonnegative().nullish(),
    completion_tokens: z.int().nonnegative().nullish(),
    prompt_tokens_details: z.object({ cached_tokens: z.int().nonnegative().nullish() }).nullish(),
  }).nullish(),
});

/** 每条记录对应一次实际模型请求，累计时只加输入与输出，缓存量已含在输入中。 */
interface CallMeasure {
  phase: "draft" | "review";
  durationMs: number;
  requestBytes: number;
  messageBytes: number;
  toolBytes: number;
  requestedTools: string[];
  toolReceipts: number;
  historyReplies: number;
  usage: { input: number | null; output: number | null; cached: number | null } | null;
}

/** 只观测本轮 SDK 出站请求。异常与拒稿同样保留已发生的调用，绝不记录请求头和原文。 */
function observeCalls(baseUrl: string, sample: B2ReplySample): CallMeasure[] {
  const calls: CallMeasure[] = [];
  const seen = new Set<string>();
  const dispatch = globalThis.fetch;
  /** 按原取消信号发往唯一配置的端点，使用副本读取供应商的工具名和用量。 */
  async function measure(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    if (request.method !== "POST" || request.url !== baseUrl.replace(/\/+$/, "") + "/chat/completions") {
      throw new Error("评测收到非目标模型请求");
    }
    const raw = await request.clone().text();
    const body = requestSchema.parse(JSON.parse(raw));
    const messages = JSON.stringify(body.messages);
    if (raw.includes(sample.check)) throw new Error("评测标注进入模型输入");
    if (!calls.length) {
      const content: string[] = [];
      for (const message of body.messages) {
        if (message.role !== "user") continue;
        for (const part of textParts.parse(message.content)) content.push(part.text);
      }
      const prompt = content.join("\n");
      for (const value of [sample.text, sample.message, sample.failedMessage, sample.draft, sample.verifiedFacts, sample.completedActions]) {
        // 业务资料按 JSON 序列化，核对多行原文时保留转义。
        if (value && !prompt.includes(value) && !prompt.includes(JSON.stringify(value))) {
          throw new Error("起草请求缺少当前原评、商家输入、原稿或已记录事实");
        }
      }
    }
    const previous = seen.size;
    for (const message of body.messages) {
      if (message.role === "tool" && message.tool_call_id) seen.add(message.tool_call_id);
    }
    let historyReplies = 0;
    for (const past of sample.history ?? []) {
      if (messages.includes(past.reply)) historyReplies++;
    }
    const names = new Set<string>();
    for (const item of body.tools) names.add(item.function.name);
    const call: CallMeasure = {
      phase: names.has("submitReviewedDraft") ? "review" : "draft",
      requestBytes: Buffer.byteLength(raw),
      messageBytes: Buffer.byteLength(messages),
      toolBytes: Buffer.byteLength(JSON.stringify(body.tools)),
      durationMs: 0, requestedTools: [], toolReceipts: seen.size - previous, historyReplies, usage: null,
    };
    calls.push(call);
    const started = performance.now();
    try {
      const response = await dispatch(request, { redirect: "error" });
      if (!response.ok) return response;
      const parsed = responseSchema.safeParse(await response.clone().json());
      if (!parsed.success) return response;
      const { choices, usage } = parsed.data;
      for (const item of choices[0]?.message.tool_calls ?? []) {
        call.requestedTools.push(names.has(item.function.name) ? item.function.name : "unknown");
      }
      // 仅记录供应商返回的实测值，字段缺失时保留空值，不能用零或字节数代替。
      if (usage) call.usage = {
        input: usage.prompt_tokens ?? null, output: usage.completion_tokens ?? null,
        cached: usage.prompt_tokens_details?.cached_tokens ?? null,
      };
      return response;
    } finally {
      call.durationMs = Math.round(performance.now() - started);
    }
  }
  vi.stubGlobal("fetch", measure);
  return calls;
}

/** 一份评测包含独立的统计和盲评卡片。真实模型是否合适由人工核对，不按固定措辞评分。 */
async function evaluate(samples: readonly B2ReplySample[], live: boolean): Promise<void> {
  const { owner, cookie } = await setupB2Baseline(live ? "live" : undefined);
  const config = getB2ServerConfig();
  const metrics = [];
  const reviews = [];
  for (const sample of samples) {
    const { taskId, command } = prepareTask(owner, sample);
    const request = b2Post(cookie, "tasks/" + taskId + "/messages", command);
    const steps = observeCalls(config.baseUrl, sample);
    const started = performance.now();
    let response: Response;
    try {
      response = await send(request, { params: Promise.resolve({ id: taskId }) });
    } finally {
      vi.unstubAllGlobals();
    }
    const durationMs = Math.round(performance.now() - started);
    const current = getB2Task(owner, taskId);
    const delivered = response.ok && !current.run && !current.runError && !!current.draft.trim();
    const { id, group, check, needsHuman, failedMessage, message, ...material } = sample;
    const card = randomUUID();
    metrics.push({
      card, id, group, durationMs, status: response.status, delivered, steps,
      // 记录应用实际显示的标记。报告中 live 为 false 时只能观察本地规则，不能据此评价模型。
      expectedHuman: needsHuman, flagged: delivered ? !!b2ReviewFlag(current) : null,
    });
    if (live) reviews.push({ card, material: { ...material, message: failedMessage ?? message }, check, reply: delivered ? current.draft : null });
  }
  if (live || process.env.B2_EVAL_REPORT === "1") {
    const root = await mkdtemp(join(tmpdir(), "b2-evaluation-"));
    await writeFile(join(root, "metrics.json"), JSON.stringify({
      live, model: config.model, timeoutMs: config.timeoutMs, maxSteps: config.maxSteps, metrics,
    }, null, 2), { mode: 0o600 });
    if (live) {
      reviews.sort(
        /** 按随机卡号打散顺序，避免显示模型和组别。 */
        (a: { card: string }, b: { card: string }): number => a.card.localeCompare(b.card),
      );
      await writeFile(join(root, "review.json"), JSON.stringify(reviews, null, 2), { mode: 0o600 });
    }
    console.info("[B2] 评测目录", root);
  }
  for (const row of metrics) {
    expect.soft(row.delivered, row.id).toBe(true);
    const deliveries: string[] = [];
    for (const step of row.steps) {
      if (!live) expect.soft(step.usage, row.id).toBeNull();
      for (const name of step.requestedTools) {
        if (name === "submitReply" || name === "submitReviewedDraft") deliveries.push(step.phase + "/" + name);
      }
    }
    expect.soft(deliveries, row.id).toEqual(["draft/submitReply", "review/submitReviewedDraft"]);
  }
}

it("合成评价通过回环供应商完成单条起草与独立审校",
  /** 相同编号会使改造前后的盲评结果无法配对。 */
  async (): Promise<void> => {
    const ids = new Set<string>();
    for (const sample of replaySamples) {
      expect(ids.has(sample.id), sample.id).toBe(false);
      ids.add(sample.id);
    }
    await evaluate(replaySamples, false);
  },
  30000,
);

it.runIf(process.env.B2_LIVE_TEST === "1")("真实供应商仅处理显式选择的合成评价",
  /** 拒绝空选择或拼错的编号，避免意外发起整批计费请求。 */
  async (): Promise<void> => {
    const wanted = process.env.B2_EVAL_SAMPLE;
    const samples = wanted === "all" ? b2ReplySamples : replaySamples.filter(
      /** 新增对照难例仅按明确编号发出，不扩大既有 all 的计费范围。 */
      (sample: B2ReplySample): boolean => sample.id === wanted,
    );
    if (!samples.length) throw new Error("请指定 B2_EVAL_SAMPLE 为样本编号或 all");
    await evaluate(samples, true);
  },
  65000 * b2ReplySamples.length,
);
