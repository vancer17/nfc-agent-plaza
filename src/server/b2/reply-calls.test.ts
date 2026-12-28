// @vitest-environment node
/** B2 隔离评测的观测边界。仅替换网络发送，真实 Request 和 Response 用于验证原响应、预算与测量。 */
import { createAlibaba } from "@ai-sdk/alibaba";
import { generateText, tool } from "ai";
import { afterEach, expect, it, vi } from "vitest";
import { observeCalls } from "@/test/b2-evaluation-calls";
import type { B2ReplySample } from "../../../test/fixtures/b2-reply";
import { b2CandidateSchema } from "./delivery";

const base = "https://b2.example.invalid/v1";
const endpoint = base + "/chat/completions";
const sample: B2ReplySample = {
  id: "synthetic", group: "观测", text: "菜品合口味。", score: 5, check: "内部评测\n标注", needsHuman: false,
  history: [{ text: "旧评价", reply: "历史回复专属标记" }],
};
const candidate = { draft: "谢谢喜欢！", message: "合成说明" };
const review = { canDeliver: false, needsHuman: true, draft: null };

/** 复现 SDK 的消息和工具目录，可在续答中重复携带上一步的回执。 */
function request(reviewing: boolean = false, receipt: boolean = false, text: string = sample.text): Request {
  const tools = reviewing ? ["submitReviewedDraft"] : ["getReplyExamples", "submitReply"];
  const messages: object[] = [{ role: "user", content: [{ type: "text", text }] }];
  if (receipt) messages.push({ role: "tool", tool_call_id: "prior", content: "历史回复专属标记" });
  return new Request(endpoint, {
    method: "POST", headers: { authorization: "fixture-secret" },
    body: JSON.stringify({ messages, tools: tools.map(
      /** 本阶段对模型公开的工具名。 */ (name: string): object => ({ function: { name } }),
    ) }),
  });
}

/** 构造供应商工具调用，允许用例传入损坏的参数文本。 */
function call(name: string, args: object | string, id: string = crypto.randomUUID()): object {
  return { id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } };
}

/** 生成非流式供应商响应，调用方可以模拟工具输出截断。 */
function reply(calls: object[], reason: string = "tool_calls"): Response {
  return Response.json({
    choices: [{ index: 0, finish_reason: reason, message: { role: "assistant", tool_calls: calls } }],
    usage: { prompt_tokens: 22, completion_tokens: 0, total_tokens: 22, prompt_tokens_details: { cached_tokens: 5 } },
  });
}

afterEach(/** 每题单独装配观测器，避免复用上一题回执或预算。 */ (): void => { vi.unstubAllGlobals(); });

it("预留后按原响应交付，只在私有结果保留候选与明确拒稿，跨步去重并区分工具请求和回填",
  /** 观测器必须保留 SDK 看到的原始内容和缓存计量，统计不含工具值或评测正文。 */
  async (): Promise<void> => {
    const first = reply([call("getReplyExamples", { limit: 1 }, "prior")]);
    const dispatch = vi.fn<typeof fetch>().mockResolvedValueOnce(first)
      .mockResolvedValueOnce(reply([call("getReplyExamples", { limit: 2 })]))
      .mockResolvedValueOnce(reply([call("submitReply", candidate)]))
      .mockResolvedValueOnce(reply([call("submitReviewedDraft", review)]));
    vi.stubGlobal("fetch", dispatch);
    const reserve = vi.fn<() => void>();
    const observed = observeCalls(base + "/", sample, reserve);
    const response = await fetch(request());
    expect(response).toBe(first);
    expect(response.bodyUsed).toBe(false);
    expect(await response.json()).toHaveProperty("choices");
    await fetch(request(false, true));
    await fetch(request(false, true));
    await fetch(request(true));
    expect(reserve).toHaveBeenCalledBefore(dispatch);
    expect(reserve).toHaveBeenCalledTimes(4);
    expect(dispatch.mock.calls[0][1]?.redirect).toBe("error");
    expect(observed.candidate).toEqual(candidate);
    expect(observed.review).toEqual(review);
    expect(observed.steps).toMatchObject([
      { phase: "draft", requestedTools: ["getReplyExamples"], usage: { input: 22, output: 0, cached: 5 } },
      { receivedTools: ["getReplyExamples"], toolReceipts: 1, historyReplies: 1 },
      { receivedTools: [], toolReceipts: 0, requestedTools: ["submitReply"] },
      { phase: "review", requestedTools: ["submitReviewedDraft"] },
    ]);
    expect(JSON.stringify(observed.steps)).not.toMatch(/历史回复专属标记|fixture-secret|谢谢喜欢|合成说明|菜品合口味/);
  });

it.each(["stop", "tool_calls", "function_call"])("完整提交的结束标记 %s 与百炼 SDK 解析一致",
  /** 仅替换 HTTP 发送，验证观测器和 SDK 读取同一条候选。 */
  async (reason: string): Promise<void> => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValueOnce(reply([call("submitReply", candidate)], reason)));
    const observed = observeCalls(base, sample, vi.fn());
    const provider = createAlibaba({ baseURL: base, apiKey: "fixture" });
    const result = await generateText({
      model: provider("test-b2"), prompt: sample.text, maxRetries: 0, toolChoice: "required",
      tools: { submitReply: tool({ inputSchema: b2CandidateSchema }) },
    });
    expect(["stop", "tool-calls"]).toContain(result.finishReason);
    expect(result.toolCalls).toMatchObject([{ toolName: "submitReply", input: candidate }]);
    expect(observed.candidate).toEqual(candidate);
  });

it.each([
  ["损坏参数", [call("submitReply", "{")], "tool_calls"],
  ["额外字段", [call("submitReply", { ...candidate, needsHuman: false })], "tool_calls"],
  ["重复提交", [call("submitReply", candidate), call("submitReply", candidate)], "tool_calls"],
  ["混合调用", [call("submitReply", candidate), call("getReplyExamples", { limit: 1 })], "tool_calls"],
  ["输出截断", [call("submitReply", candidate)], "length"],
] as const)("%s时只保留用量，不采信候选",
  /** 响应可正常解析也必须验证是唯一完整的提交。 */
  async (_case: string, calls: readonly object[], reason: string): Promise<void> => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValueOnce(reply([...calls], reason)));
    const observed = observeCalls(base, sample, vi.fn());
    await fetch(request());
    expect(observed.candidate).toBeUndefined();
    expect(observed.steps[0].usage?.input).toBe(22);
  });

it("重复阶段与矛盾审校不提供回溯正文，无法解析的上游响应仍原样返回",
  /** 不能从连续提交中任选一条，也不能把观测器的异常替换成供应商异常。 */
  async (): Promise<void> => {
    const dispatch = vi.fn<typeof fetch>().mockResolvedValueOnce(reply([call("submitReply", candidate)]))
      .mockResolvedValueOnce(reply([call("submitReply", candidate)]))
      .mockResolvedValueOnce(reply([call("submitReviewedDraft", { ...review, draft: "拒绝却有正文" })]))
      .mockResolvedValueOnce(new Response("损坏响应"));
    vi.stubGlobal("fetch", dispatch);
    const observed = observeCalls(base, sample, vi.fn());
    await fetch(request());
    await fetch(request());
    await fetch(request(true));
    expect(observed.candidate).toBeUndefined();
    expect(observed.review).toBeUndefined();
    expect(await (await fetch(request(true))).text()).toBe("损坏响应");
    expect(observed.steps[3].usage).toBeNull();
  });

it("预留前拦截其他端点和标注泄露，额度耗尽不发请求",
  /** 拦截的尝试不增加已发生的费用。 */
  async (): Promise<void> => {
    const dispatch = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", dispatch);
    const reserve = vi.fn(/** 模拟预留失败。 */ (): never => { throw new Error("额度耗尽"); });
    const observed = observeCalls(base, sample, reserve);
    await expect(fetch(endpoint + "?other=1", { method: "POST" })).rejects.toThrow();
    await expect(fetch(request(false, false, JSON.stringify(sample)))).rejects.toThrow("评测标注");
    await expect(fetch(request())).rejects.toThrow("额度耗尽");
    expect(reserve).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    expect(observed.steps).toEqual([]);
  });

it("合成联系渠道未经本轮授权时在外发前拦截，授权后只统计是否出现",
  /** 使用同一段带有合成标记的材料，区分获准的店内请求和受限的平台请求。 */
  async (): Promise<void> => {
    const contact = "合成反馈台", message = "请写上反馈渠道。";
    for (const source of [{}, { platform: "meituan", contactAuthorized: true }, { contactAuthorized: true }] as const) {
      const dispatch = vi.fn<typeof fetch>().mockResolvedValueOnce(reply([call("submitReply", candidate)]));
      vi.stubGlobal("fetch", dispatch);
      const observed = observeCalls(base, { ...sample, message, contact, ...source }, vi.fn());
      const pending = fetch(request(false, false, sample.text + message + contact));
      if ("contactAuthorized" in source && !("platform" in source)) {
        await pending;
        expect(observed.steps).toMatchObject([{ hasContact: true }]);
        expect(JSON.stringify(observed)).not.toContain(contact);
      } else {
        await expect(pending).rejects.toThrow("未获本轮授权");
        expect(dispatch).not.toHaveBeenCalled();
        expect(observed).toMatchObject({ blockedContact: true, steps: [] });
      }
    }
  });

it("出站前取消不占预算，派发后断连保留一次用量未知的调用",
  /** 原异常继续交给 SDK，缺失用量由评测入口决定是否暂停。 */
  async (): Promise<void> => {
    const error = new TypeError("连接中断");
    const dispatch = vi.fn<typeof fetch>().mockRejectedValueOnce(error);
    vi.stubGlobal("fetch", dispatch);
    const reserve = vi.fn<() => void>();
    const observed = observeCalls(base, sample, reserve);
    await expect(fetch(request(), { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    await expect(fetch(request())).rejects.toBe(error);
    expect(reserve).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(observed.steps).toMatchObject([{ phase: "draft", usage: null, requestedTools: [] }]);
  });
