/**
 * B2 隔离评测的 SDK 请求观测。只允许测试入口指定的模型端点。
 * 统计不含请求头、工具参数或原文，合成样本的两阶段正文仅供本次私有复核。
 */
import { vi } from "vitest";
import { z } from "zod";
import { b2CandidateSchema, b2ReviewSubmissionSchema } from "@/server/b2/delivery";
import type { B2ReplySample } from "../../test/fixtures/b2-reply";

// 完整保留工具描述、参数和消息结构，按 SDK 发送的 JSON 计算各部分字节数。
const requestSchema = z.object({
  messages: z.array(z.looseObject({ role: z.string(), tool_call_id: z.string().optional() })),
  tools: z.array(z.looseObject({ function: z.looseObject({ name: z.string() }) })),
});
const textParts = z.array(z.object({ type: z.literal("text"), text: z.string() }));
const count = z.int().nonnegative().nullish();
// 用量与工具回执各自解析，模型输出损坏时不能丢掉已报告的计量。
const responseSchema = z.object({
  usage: z.object({
    prompt_tokens: count, completion_tokens: count,
    prompt_tokens_details: z.object({ cached_tokens: count }).nullish(),
  }).nullish().catch(null),
  choices: z.array(z.object({
    index: z.number(),
    finish_reason: z.string().nullish(),
    message: z.object({
      role: z.literal("assistant").nullish(),
      tool_calls: z.array(z.object({
        id: z.string(), type: z.string(),
        function: z.object({ name: z.string(), arguments: z.string() }),
      })).nullish(),
    }),
  })).catch([]),
});

/** 一次真实出站的计量。缓存用量已含在输入中，缺失值不折算为零。 */
export interface CallMeasure {
  phase: "draft" | "review";
  durationMs: number;
  requestBytes: number;
  messageBytes: number;
  toolBytes: number;
  requestedTools: string[];
  /** 本次出站首次携带的工具回执，按调用编号跨步去重，只保存工具名称。 */
  receivedTools: string[];
  toolReceipts: number;
  historyReplies: number;
  /** 合成配置的原值在本步输入中出现，不能据此判断回复是否理解了它。 */
  hasHours: boolean;
  /** 语境题本步工具回执或审校依据中的合成门店字段，排除候选稿自带的内容。 */
  storeFields?: string[];
  usage: { input: number | null; output: number | null; cached: number | null } | null;
}

/** 私有回溯材料与可汇总的请求计量分开。候选、审校均沿用正式工具协议。 */
interface Observation {
  steps: CallMeasure[];
  blockedContact: boolean;
  candidate?: z.output<typeof b2CandidateSchema>;
  review?: z.output<typeof b2ReviewSubmissionSchema>;
}

/** 无效参数不产生回溯正文，解析错误也不应暴露原始 JSON。 */
function parseJson(value: string): unknown {
  try { return JSON.parse(value); }
  catch { return undefined; }
}

/** 从 SDK 消息中分离业务材料与工具回执，避免把候选稿中的文字视为实际取得的依据。 */
function businessMessages(messages: z.output<typeof requestSchema>["messages"]): { input: Record<string, unknown>; receipts: unknown[] } {
  const users: unknown[] = [], receipts: unknown[] = [];
  for (const message of messages) {
    if (message.role === "user") users.push(message.content);
    if (message.role === "tool") receipts.push(JSON.parse(z.string().parse(message.content)));
  }
  if (users.length !== 1) throw new Error("评测请求应只含一条业务输入");
  const [part] = textParts.length(1).parse(users[0]);
  return { input: z.record(z.string(), z.unknown()).parse(parseJson(part.text)), receipts };
}

/** 回环测试同时核查业务材料、工具回执和工具参数目录。 */
export function outbound(body: string): { input: Record<string, unknown>; tools: Map<string, unknown>; receipts: unknown[] } {
  const { messages, tools: catalog } = requestSchema.parse(parseJson(body));
  const tools = new Map<string, unknown>();
  for (const tool of catalog) tools.set(tool.function.name, tool.function.parameters);
  return { ...businessMessages(messages), tools };
}

/** 评测文字可能位于纯文本、消息 JSON 或其中嵌套的工具 JSON，换行与引号须按对应层次核对。 */
function containsText(body: string, value: string): boolean {
  if (body.includes(value)) return true;
  const encoded = JSON.stringify(value).slice(1, -1);
  return body.includes(encoded) || body.includes(JSON.stringify(encoded).slice(1, -1));
}

/** 核对第一轮原始输入，避免改写和重试只发送原评。 */
function checkInput(messages: z.output<typeof requestSchema>["messages"], sample: B2ReplySample): void {
  const content: string[] = [];
  for (const message of messages) {
    if (message.role !== "user") continue;
    const parts = textParts.safeParse(message.content);
    if (!parts.success) throw new Error("起草请求的用户资料格式异常");
    for (const part of parts.data) content.push(part.text);
  }
  const prompt = content.join("\n");
  for (const value of [sample.text, sample.message, sample.failedMessage, sample.shortcut, sample.draft, sample.verifiedFacts, sample.completedActions]) {
    if (value && !containsText(prompt, value)) {
      throw new Error("起草请求缺少当前原评、商家输入、原稿或已记录事实");
    }
  }
}

/** 在本题内安装观测器。调用方在发送前预留额度，评测结束后负责恢复全局 fetch。 */
export function observeCalls(baseUrl: string, sample: B2ReplySample, beforeCall: () => void): Observation {
  const observation: Observation = { steps: [], blockedContact: false };
  const endpoint = baseUrl.replace(/\/+$/, "") + "/chat/completions";
  const dispatch = globalThis.fetch;
  const namesById = new Map<string, string>();
  const seen = new Set<string>();
  const submitted = new Set<CallMeasure["phase"]>();

  /** 只读取响应副本。截断、多选项、混合或重复提交均不能作为该阶段的合法结果。 */
  async function record(response: Response, step: CallMeasure, names: Set<string>): Promise<void> {
    let body: unknown;
    try { body = await response.clone().json(); }
    catch { return; } // SDK 仍收到原响应并自行处理损坏的正文。
    const parsed = responseSchema.safeParse(body);
    if (!parsed.success) return;
    const { choices, usage } = parsed.data;
    if (usage) step.usage = {
      input: usage.prompt_tokens ?? null, output: usage.completion_tokens ?? null,
      cached: usage.prompt_tokens_details?.cached_tokens ?? null,
    };
    if (!response.ok) return;
    const choice = choices[0];
    const calls = choice?.message.tool_calls ?? [];
    for (const item of calls) {
      const name = names.has(item.function.name) ? item.function.name : "unknown";
      step.requestedTools.push(name);
      namesById.set(item.id, name);
    }
    const drafting = step.phase === "draft";
    if (!step.requestedTools.includes(drafting ? "submitReply" : "submitReviewedDraft")) return;
    if (submitted.has(step.phase)) {
      delete observation[drafting ? "candidate" : "review"];
      return;
    }
    submitted.add(step.phase);
    // 百炼 SDK 将后两种结束标记都映射为 tool-calls，stop 也允许附带合法工具参数。
    if (choices.length !== 1 || !["stop", "tool_calls", "function_call"].includes(choice.finish_reason ?? "") ||
        calls.length !== 1 || calls[0].type !== "function") return;
    const args = parseJson(calls[0].function.arguments);
    if (drafting) {
      const result = b2CandidateSchema.safeParse(args);
      if (result.success) observation.candidate = result.data;
    } else {
      const result = b2ReviewSubmissionSchema.safeParse(args);
      if (result.success) observation.review = result.data;
    }
  }

  /** 先校验专用端点和合成输入，预留成功才发请求。失败调用也计时，原信号和响应交给 SDK。 */
  async function measure(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    if (request.method !== "POST" || request.url !== endpoint) throw new Error("评测收到非目标模型请求");
    const raw = await request.clone().text();
    const parsed = requestSchema.safeParse(parseJson(raw));
    if (!parsed.success) throw new Error("评测收到无效的模型请求");
    const { messages, tools } = parsed.data;
    const names = new Set<string>();
    for (const item of tools) names.add(item.function.name);
    const reviewing = names.has("submitReviewedDraft");
    if (reviewing === names.has("submitReply")) throw new Error("评测无法区分起草和审校请求");
    if (containsText(raw, sample.check)) throw new Error("评测标注进入模型输入");
    if (!observation.steps.length) checkInput(messages, sample);
    const serialized = JSON.stringify(messages);
    const storeFields: string[] = [];
    if (sample.store) {
      const { input, receipts } = businessMessages(messages);
      const evidence = JSON.stringify(reviewing ? input.storeContexts ?? [] : receipts);
      for (const [field, value] of Object.entries(sample.store)) {
        if (!value) continue;
        if (!observation.steps.length && containsText(raw, value)) {
          throw new Error("门店资料对照的首轮输入已含合成配置，无法验证按需查询");
        }
        if (containsText(evidence, value)) storeFields.push(field);
      }
    }
    if (sample.contact && containsText(raw, sample.contact)) {
      observation.blockedContact = true;
      throw new Error("评测发现未获本轮授权的合成渠道，已在发送前拦截");
    }
    let historyReplies = 0;
    for (const past of sample.history ?? []) {
      if (past.reply && containsText(serialized, past.reply)) historyReplies++;
    }
    request.signal.throwIfAborted();
    beforeCall();
    const receivedTools: string[] = [];
    for (const message of messages) {
      const id = message.tool_call_id;
      if (message.role !== "tool" || !id || seen.has(id)) continue;
      seen.add(id);
      receivedTools.push(namesById.get(id) ?? "unknown");
    }
    const step: CallMeasure = {
      phase: reviewing ? "review" : "draft",
      requestBytes: Buffer.byteLength(raw), messageBytes: Buffer.byteLength(serialized),
      toolBytes: Buffer.byteLength(JSON.stringify(tools)), durationMs: 0,
      requestedTools: [], receivedTools, toolReceipts: receivedTools.length, historyReplies, usage: null,
      hasHours: !!sample.businessHours && containsText(serialized, sample.businessHours),
      storeFields: sample.store ? storeFields : undefined,
    };
    observation.steps.push(step);
    const started = performance.now();
    try {
      const response = await dispatch(request, { redirect: "error" });
      await record(response, step, names);
      return response;
    } finally {
      step.durationMs = Math.round(performance.now() - started);
    }
  }

  vi.stubGlobal("fetch", measure);
  return observation;
}
