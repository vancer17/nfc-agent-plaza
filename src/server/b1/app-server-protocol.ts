/**
 * B1 单轮 Codex 0.180.0 stdio 协议。只解析实验协议中实际消费的字段，
 * 工具执行和业务事件均交给持有租约的执行进程，推理和工具内容不进入回答流。
 */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { executionLimits } from "../../domain/b1/execution.ts";

/** 本次运行的文本、临时工具清单及已绑定业务租约的回调。 */
export interface AppServerTurn {
  model: string;
  prompt: string;
  instructions: string;
  tools: { name: string; description: string; inputSchema: Record<string, unknown> }[];
  signal: AbortSignal;
  /** 确认内部线程和回合已持久化，成功后才允许首个模型请求出站。 */
  started(threadId: string, turnId: string): Promise<void>;
  /** 只投影明确标记为最终回答的增量正文。 */
  delta(text: string): Promise<void>;
  /** 由执行进程将本轮动态工具请求送至受控 MCP，返回单条业务回执。 */
  call(callId: string, name: string, args: unknown): Promise<{ success: boolean; text: string }>;
  /** 按原生临时线程的累计用量更新本轮成本，重复通知不累加。 */
  usage(input: number, output: number): Promise<void>;
}

/** 隔离模式必须同时提供基础指令和应用指令，经营者文本只放在用户消息中。 */
export const baseInstructions = "只使用本轮授权的工具，按应用指令作答。";

const envelope = z.object({
  id: z.union([z.int(), z.string()]).optional(), method: z.string().optional(),
  params: z.unknown().optional(), result: z.unknown().optional(), error: z.unknown().optional(),
});
const initialized = z.object({ userAgent: z.string().startsWith("plaza/0.180.0 ") });
const threadStarted = z.object({
  isolatedDynamicTools: z.literal(true), model: z.string(), modelProvider: z.literal("plaza"),
  thread: z.object({ id: z.string().min(1), ephemeral: z.literal(true), environments: z.array(z.never()).length(0) }),
  approvalPolicy: z.literal("never"), sandbox: z.object({ type: z.literal("readOnly"), networkAccess: z.literal(false) }),
});
const turnStarted = z.object({ turn: z.object({ id: z.string().min(1), status: z.literal("inProgress") }) });
const owned = z.object({ threadId: z.string(), turnId: z.string() });
const toolCall = owned.extend({ namespace: z.null(), tool: z.string(), callId: z.string().min(1), arguments: z.unknown() });
const itemStarted = owned.extend({ item: z.object({ type: z.string(), id: z.string(), phase: z.string().nullish() }) });
const messageDelta = owned.extend({ itemId: z.string(), delta: z.string() });
const usage = owned.extend({ tokenUsage: z.object({ total: z.object({ inputTokens: z.int().nonnegative(), outputTokens: z.int().nonnegative() }) }) });
const completed = z.object({
  threadId: z.string(), turn: z.object({ id: z.string(), status: z.string(), items: z.array(z.unknown()) }),
});
const answer = z.object({
  type: z.literal("agentMessage"), id: z.string(), text: z.string(), phase: z.literal("final_answer").nullish(),
});

/** 按本机固定版本的实验协议校验消息。错误不包含模型输出、工具入参或原始响应。 */
function checked<T>(schema: z.ZodType<T>, data: unknown): T {
  const value = schema.safeParse(data);
  if (!value.success) throw new Error("经营分析进程返回了不兼容的协议消息");
  return value.data;
}

/** 读取一行双向 RPC，解析异常时不把原始内容带回业务日志。 */
function decode(line: string): z.infer<typeof envelope> {
  let data: unknown;
  try { data = JSON.parse(line); }
  catch { throw new Error("经营分析进程的消息格式无效"); }
  return checked(envelope, data);
}

/** 在新连接完成初始化、隔离校验及单回合双向调用，只以当前回合成功终态的最后一条回答为准。 */
export async function runTurn(
  options: AppServerTurn, input: Writable, output: Readable, allowProvider: () => void,
): Promise<string> {
  const { signal, model, tools } = options;
  signal.throwIfAborted();
  const lines = createInterface({ input: output });
  const calls = new Set<string>();
  const interrupted = Promise.withResolvers<void>();
  let expected: number | undefined = 1;
  let threadId = "", turnId = "";
  let pendingUserTurn: string | undefined;
  let streaming: { id: string; text: string } | undefined;
  let interruptTimer: NodeJS.Timeout | undefined;

  /** 写入本连接上的一条消息。App Server 的 stdio 约定不附加 JSON-RPC 版本字段。 */
  function send(message: Record<string, unknown>): void {
    input.write(JSON.stringify(message) + "\n");
  }

  /** 验证通知和反向请求属于已登记的线程与回合。 */
  function belongs(event: z.infer<typeof owned>): boolean {
    return !!turnId && event.threadId === threadId && event.turnId === turnId;
  }

  /** 已启动的回合先请求中断，等终态或短暂宽限期结束再回收子进程。 */
  function interrupt(): void {
    interrupted.resolve();
    if (!turnId || !input.writable) {
      lines.close();
      return;
    }
    send({ id: 4, method: "turn/interrupt", params: { threadId, turnId } });
    interruptTimer = setTimeout(
      /** 子进程未确认终态时退出读取循环，由沙箱负责强制终止。 */
      (): void => lines.close(), 2000,
    );
  }

  signal.addEventListener("abort", interrupt, { once: true });
  try {
    send({ id: 1, method: "initialize", params: {
      clientInfo: { name: "plaza", version: "1" }, capabilities: { experimentalApi: true },
    } });
    for await (const line of lines) {
      const { id, method, params, result, error } = decode(line);
      if (signal.aborted) {
        // 中断受理不是回合终态。不再分发工具，也不提交竞态到达的答案。
        if (method === "turn/completed") {
          const event = checked(completed, params);
          if (event.threadId === threadId && event.turn.id === turnId) break;
        }
        continue;
      }
      if (error !== undefined) throw new Error("经营分析进程拒绝了运行请求");
      if (!method && id !== undefined && id !== expected) throw new Error("经营分析进程返回了未知请求的回执");
      if (method && id !== undefined) {
        const request = toolCall.safeParse(params);
        if (method !== "item/tool/call" || !request.success || !belongs(request.data) ||
            calls.size >= executionLimits.tools || calls.has(request.data.callId) ||
            !tools.some(
              /** 只有从本轮 MCP 目录下发的名称才允许转发。 */
              (tool: AppServerTurn["tools"][number]): boolean => tool.name === request.data.tool,
            )) {
          send({ id, error: { code: -32601, message: "本轮未授权" } });
          throw new Error("经营分析进程请求了未授权或重复的操作");
        }
        const call = request.data;
        calls.add(call.callId);
        const receipt = await Promise.race([options.call(call.callId, call.tool, call.arguments), interrupted.promise]);
        if (!receipt || signal.aborted) continue;
        if (Buffer.byteLength(receipt.text) > executionLimits.receiptBytes) throw new Error("经营工具回执超过本轮上限");
        send({ id, result: { success: receipt.success, contentItems: [{ type: "inputText", text: receipt.text }] } });
      } else if (id === 1) {
        checked(initialized, result);
        expected = 2;
        send({ method: "initialized", params: {} });
        const dynamicTools = [];
        for (const tool of tools) dynamicTools.push({ type: "function", ...tool });
        send({ id: 2, method: "thread/start", params: {
          model, ephemeral: true, environments: [], isolatedDynamicTools: true, dynamicTools,
          baseInstructions, developerInstructions: options.instructions,
        } });
      } else if (id === 2) {
        const started = checked(threadStarted, result);
        if (started.model !== model) throw new Error("经营分析模型不匹配");
        expected = 3;
        threadId = started.thread.id;
        send({ id: 3, method: "turn/start", params: { threadId, input: [{ type: "text", text: options.prompt }] } });
      } else if (id === 3) {
        expected = undefined;
        turnId = checked(turnStarted, result).turn.id;
        if (pendingUserTurn !== undefined && pendingUserTurn !== turnId) throw new Error("经营分析消息不属于当前回合");
        await Promise.race([options.started(threadId, turnId), interrupted.promise]);
        if (!signal.aborted) allowProvider();
      } else if (method === "item/started") {
        const event = checked(itemStarted, params);
        // 原生用户消息通知可先于 turn/start 回执抵达。只记下待核对编号，不提前登记或出站。
        if (expected === 3 && event.threadId === threadId && event.item.type === "userMessage" && pendingUserTurn === undefined) {
          pendingUserTurn = event.turnId;
          continue;
        }
        if (!belongs(event)) throw new Error("经营分析消息不属于当前回合");
        if (event.item.type === "agentMessage" && event.item.phase === "final_answer") {
          if (streaming) throw new Error("经营分析进程返回了多条最终回答");
          streaming = { id: event.item.id, text: "" };
        }
      } else if (method === "item/agentMessage/delta") {
        const event = checked(messageDelta, params);
        if (!belongs(event)) throw new Error("经营分析正文不属于当前回合");
        if (streaming && event.itemId === streaming.id && event.delta) {
          streaming.text += event.delta;
          await Promise.race([options.delta(event.delta), interrupted.promise]);
        }
      } else if (method === "thread/tokenUsage/updated") {
        const event = checked(usage, params);
        if (!belongs(event)) throw new Error("经营分析用量不属于当前回合");
        await Promise.race([options.usage(event.tokenUsage.total.inputTokens, event.tokenUsage.total.outputTokens), interrupted.promise]);
      } else if (method === "turn/completed") {
        const event = checked(completed, params);
        if (!turnId || event.threadId !== threadId || event.turn.id !== turnId || event.turn.status !== "completed") {
          throw new Error("经营分析回合未成功完成");
        }
        const message = checked(answer, event.turn.items.at(-1));
        if (!message.text.trim() || (streaming && (message.id !== streaming.id || !message.text.startsWith(streaming.text)))) {
          throw new Error("经营分析最终回答为空或与流式正文不符");
        }
        return message.text;
      }
    }
    signal.throwIfAborted();
    throw new Error("经营分析进程在回合完成前退出");
  } finally {
    clearTimeout(interruptTimer);
    signal.removeEventListener("abort", interrupt);
    lines.close();
  }
}
