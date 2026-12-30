/**
 * B1 单轮 Codex 0.180.0 stdio 协议。只解析实验协议中实际消费的字段，
 * 工具执行和业务事件均交给持有租约的执行进程，推理和工具内容不进入回答流。
 */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { executionLimits, type Job, type ProviderFailure } from "../../domain/b1/execution.ts";

/** 工具正文与主机资源提示分开传递，提示不参与业务结果的解析、引用或归档。 */
export interface ToolReply {
  success: boolean;
  text: string;
  resourceHint?: string;
  /** 仅通用计算沙箱可返回重新编码的本地图像，不接受外部 URL。 */
  images?: readonly string[];
}

/** 本次运行的图文、临时工具清单及已绑定业务租约的回调。 */
export interface AppServerTurn {
  /** 只能由执行进程传入，业务指令、模型和外部调用均不能指定存储路径。 */
  native?: NonNullable<Job["native"]> & { root: string };
  /** 按尝试创建的隔离目录。缺少时保持原生只读模式，不下发执行工具。 */
  workspace?: { input: string; work: string };
  model: string;
  prompt: string;
  /** Worker 按本次许可和文件版本取得的有序图块，仅用于原生用户输入。 */
  images?: readonly string[];
  instructions: string;
  tools: { name: string; description: string; inputSchema: Record<string, unknown> }[];
  signal: AbortSignal;
  /** 确认内部线程和回合已持久化，成功后才允许首个模型请求出站。 */
  started(threadId: string, turnId: string): Promise<void>;
  /** 只投影明确标记为最终回答的增量正文。 */
  delta(text: string): Promise<void>;
  /** 由执行进程将本轮动态工具请求送至受控 MCP，返回单条业务回执。 */
  call(callId: string, name: string, args: unknown): Promise<ToolReply>;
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
  isolatedDynamicTools: z.boolean().optional(), model: z.string(), modelProvider: z.literal("plaza"),
  thread: z.object({ id: z.string().min(1), ephemeral: z.boolean(), environments: z.array(z.unknown()) }),
  approvalPolicy: z.literal("never"), sandbox: z.discriminatedUnion("type", [
    z.object({ type: z.literal("readOnly"), networkAccess: z.literal(false) }),
    z.object({ type: z.literal("workspaceWrite"), writableRoots: z.tuple([]), networkAccess: z.literal(false),
      excludeTmpdirEnvVar: z.literal(true), excludeSlashTmp: z.literal(true) }),
  ]),
});
const turnStarted = z.object({ turn: z.object({ id: z.string().min(1), status: z.literal("inProgress") }) });
const owned = z.object({ threadId: z.string(), turnId: z.string() });
const toolCall = owned.extend({ namespace: z.null(), tool: z.string(), callId: z.string().min(1), arguments: z.unknown() });
const item = z.object({ type: z.string(), id: z.string().min(1), phase: z.string().nullish(), text: z.unknown().optional() });
const itemEvent = owned.extend({ item });
const messageDelta = owned.extend({ itemId: z.string(), delta: z.string() });
const usage = owned.extend({ tokenUsage: z.object({ total: z.object({ inputTokens: z.int().nonnegative(), outputTokens: z.int().nonnegative() }) }) });
const completed = z.object({
  threadId: z.string(), turn: z.object({ id: z.string(), status: z.string(), items: z.array(item) }),
});

/** 模型请求失败的可见分类。禁止携带原始请求体、上游事件和凭证。 */
export class ProviderError extends Error {
  readonly reason: ProviderFailure;
  /** 对预算、单次请求超时和传输异常使用固定原因，供执行槽持久化。 */
  constructor(reason: ProviderError["reason"]) {
    super(reason === "payload_too_large" ? "模型请求或响应超过大小上限"
      : reason === "context_changed" ? "模型上下文无法核实"
      : reason === "upstream_timeout" ? "模型单次请求超时" : "模型事件流中断");
    this.name = "ProviderError";
    this.reason = reason;
  }
}

/** 回合虽然可能成功，但缺少可信正文边界。业务层区分答复缺失和执行故障。 */
export class MissingAnswerError extends Error {
  /** 仅携带可归类的固定说明，不回显未确认的消息或工具内容。 */
  constructor() {
    super("无法确认经营分析的完整回答");
    this.name = "MissingAnswerError";
  }
}

/** 同一线程和回合内，按原生消息编号合并流式片段、完成回执和终态摘要。 */
interface Message {
  phase?: string;
  delta: string;
  text?: string;
  tools: number;
}

/** 仅接受原生助理消息。过程说明永不投影，缺阶段的完成消息等回合成功再归并。 */
class TurnAnswer {
  private readonly messages = new Map<string, Message>();
  private readonly otherIds = new Set<string>();
  private streamed = "";

  /** 记录首见顺序及当时已调用的工具数。同一编号的明确阶段与完成正文必须一致。 */
  record(event: z.infer<typeof item>, tools: number, complete: boolean): void {
    if (event.type !== "agentMessage") {
      if (this.messages.has(event.id)) throw new MissingAnswerError();
      this.otherIds.add(event.id);
      return;
    }
    if (this.otherIds.has(event.id)) throw new MissingAnswerError();
    const message: Message = this.messages.get(event.id) ?? { delta: "", tools };
    if (event.phase != null) {
      if (message.phase !== undefined && message.phase !== event.phase) throw new MissingAnswerError();
      message.phase = event.phase;
    }
    if (complete) {
      if (typeof event.text !== "string" || !event.text.startsWith(message.delta) ||
          (message.text !== undefined && message.text !== event.text)) throw new MissingAnswerError();
      message.text = event.text;
    }
    this.messages.set(event.id, message);
  }

  /** 增量只补到已经开始的同编号消息，按最终消息顺序发布尚未展示的前缀。 */
  append(id: string, delta: string): string {
    const current = this.messages.get(id);
    if (!current || current.text !== undefined) throw new MissingAnswerError();
    current.delta += delta;
    if (!delta || current.phase !== "final_answer") return "";
    const parts: string[] = [];
    for (const message of this.messages.values()) {
      if (message.phase === undefined && message.text?.trim()) return "";
      if (message.phase !== "final_answer") continue;
      if (message === current) break;
      if (message.text === undefined) return "";
      parts.push(message.text);
    }
    parts.push(current.delta);
    const text = parts.join("\n\n");
    if (text.length > executionLimits.answerChars) throw new ProviderError("payload_too_large");
    if (!text.startsWith(this.streamed)) throw new MissingAnswerError();
    const extra = text.slice(this.streamed.length);
    this.streamed = text;
    return extra;
  }

  /** 原生摘要可能只有末段。用其核准最后一条消息，前段须有独立的完成回执或明确最终阶段。 */
  finish(items: z.infer<typeof item>[], tools: number): string {
    let terminal: z.infer<typeof item> | undefined;
    for (const event of items) {
      if (["dynamicToolCall", "commandExecution", "imageView"].includes(event.type)) terminal = undefined;
      if (event.type !== "agentMessage") {
        this.record(event, tools, true);
        continue;
      }
      const prior = this.messages.get(event.id);
      const phase = event.phase ?? prior?.phase;
      if (phase != null || prior?.text !== undefined) this.record(event, tools, true);
      if (phase != null && phase !== "final_answer") continue;
      // 同一段摘要内有多条候选正文时，前一条不能只凭它在列表中出现就当作已完成。
      if (terminal && terminal.id !== event.id && this.messages.get(terminal.id)?.text === undefined) throw new MissingAnswerError();
      terminal = event;
    }
    if (!terminal) throw new MissingAnswerError();
    this.record(terminal, tools, true);
    const last = this.messages.get(terminal.id);
    if (!last?.text?.trim() || last.tools !== tools) throw new MissingAnswerError();
    const parts: string[] = [];
    let end: Message | undefined;
    for (const message of this.messages.values()) {
      if (message.phase === "final_answer" && message.text === undefined) throw new MissingAnswerError();
      if (message.phase !== undefined && message.phase !== "final_answer") continue;
      if (!message.text?.trim()) continue;
      // 完整的无阶段消息和明确终答混在一起时，无法排除前文被漏发或过程文字被误发。
      if (message.phase !== last.phase) throw new MissingAnswerError();
      parts.push(message.text);
      end = message;
    }
    const text = parts.join("\n\n");
    if (text.length > executionLimits.answerChars) throw new ProviderError("payload_too_large");
    if (end !== last || !text.startsWith(this.streamed)) throw new MissingAnswerError();
    return text;
  }
}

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

/** 在新连接完成初始化、隔离校验及单回合双向调用，成功终态核准后交付完整正文。 */
export async function runTurn(
  options: AppServerTurn, input: Writable, output: Readable, allowProvider: () => void,
): Promise<string> {
  const { signal, model, tools } = options;
  signal.throwIfAborted();
  const lines = createInterface({ input: output });
  const calls = new Set<string>();
  // 上层的 abort 同时取消工具或回执本身，当前回调结束后立刻移除本次监听。
  // 若所有片段都与同一个长驻 Promise 竞速，其订阅会一直保留到本轮结束。
  /** 单次等待受中断信号约束，取消后不把迟到的工具结果写回原生线程。 */
  async function cancellable<T>(work: Promise<T>): Promise<T | undefined> {
    const interrupted = Promise.withResolvers<undefined>();
    /** 只标记中断，不引入来自事件总线的返回值。 */
    function cancel(): void { interrupted.resolve(undefined); }
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) interrupted.resolve(undefined);
    try { return await Promise.race([work, interrupted.promise]); }
    finally { signal.removeEventListener("abort", cancel); }
  }
  let expected: number | undefined = 1;
  let threadId = "", turnId = "";
  let pendingUserTurn: string | undefined;
  const answer = new TurnAnswer();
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
      if (error !== undefined && id === 2 && options.native?.resume) throw new ProviderError("context_changed");
      if (error !== undefined) throw new Error("经营分析进程拒绝了运行请求");
      if (!method && id !== undefined && id !== expected) throw new Error("经营分析进程返回了未知请求的回执");
      if (method && id !== undefined) {
        if (method === "item/tool/requestUserInput") {
          // 当前回合的输入请求直接拒绝，既不转发问题也不代答。仍允许原生进程继续返回诊断。
          const request = owned.safeParse(params);
          if (request.success && belongs(request.data)) {
            send({ id, error: { code: -32601, message: "本轮不支持向经营者提问，请根据现有资料继续作答。" } });
            continue;
          }
        }
        const request = toolCall.safeParse(params);
        if (method !== "item/tool/call" || !request.success || !belongs(request.data) ||
            calls.has(request.data.callId) ||
            !tools.some(
              /** 只有从本轮 MCP 目录下发的名称才允许转发。 */
              (tool: AppServerTurn["tools"][number]): boolean => tool.name === request.data.tool,
            )) {
          send({ id, error: { code: -32601, message: "本轮未授权" } });
          throw new Error("经营分析进程请求了未授权或重复的操作");
        }
        const call = request.data;
        calls.add(call.callId);
        const receipt = await cancellable(options.call(call.callId, call.tool, call.arguments));
        if (!receipt || signal.aborted) continue;
        const bytes = Buffer.byteLength(receipt.text);
        if (bytes > executionLimits.receiptBytes) throw new Error("经营工具回执超过本轮上限");
        const contentItems: ({ type: "inputText"; text: string } | { type: "inputImage"; imageUrl: string })[] = [
          { type: "inputText", text: receipt.text },
        ];
        for (const imageUrl of receipt.images ?? []) {
          if (call.tool !== "analyze_files" || !receipt.success || !imageUrl.startsWith("data:image/jpeg;base64,")) {
            throw new ProviderError("context_changed");
          }
          contentItems.push({ type: "inputImage", imageUrl });
        }
        if (receipt.resourceHint && bytes + Buffer.byteLength(receipt.resourceHint) <= executionLimits.receiptBytes) {
          contentItems.push({ type: "inputText", text: receipt.resourceHint });
        }
        send({ id, result: { success: receipt.success, contentItems } });
      } else if (id === 1) {
        checked(initialized, result);
        expected = 2;
        send({ method: "initialized", params: {} });
        const dynamicTools = [];
        for (const tool of tools) dynamicTools.push({ type: "function", ...tool });
        // 仅上传附件时没有店主原话，MCP 不授予笔记提案。原生线程的动态工具名只能在创建时注册。
        // 只给单店持久线程预留名称。向模型公布的参数和实际可执行操作仍逐轮取自 MCP。
        const names = new Set<string>();
        for (const tool of tools) names.add(tool.name);
        if (options.native && names.has("open_workspace_file") && names.has("get_store_overview") && !names.has("propose_operating_note")) {
          dynamicTools.push({ type: "function", name: "propose_operating_note", description: "以当轮权限为准",
            inputSchema: { type: "object", properties: {} } });
        }
        const setup = { model, baseInstructions, developerInstructions: options.instructions };
        // 固定版本的隔离工具模式只支持临时线程。持久线程由代理收窄目录，执行入口再核对一次。
        if (options.native?.resume) {
          send({ id: 2, method: "thread/resume", params: {
            ...setup, threadId: options.native.resume.threadId, excludeTurns: true,
          } });
        } else {
          send({ id: 2, method: "thread/start", params: {
            ...setup, ephemeral: !options.native, environments: options.workspace ? undefined : [], isolatedDynamicTools: options.native || options.workspace ? undefined : true, dynamicTools,
          } });
        }
      } else if (id === 2) {
        const started = checked(threadStarted, result);
        const resume = options.native?.resume;
        // resume 回执会列出默认环境，turn/start 再明确关闭。本地命令在上游返回时即被拦截。
        if (started.thread.ephemeral !== !options.native || (!options.native && !options.workspace && !started.isolatedDynamicTools) ||
            started.sandbox.type !== (options.workspace ? "workspaceWrite" : "readOnly") ||
            (resume && started.thread.id !== resume.threadId) ||
            (options.workspace ? !z.tuple([z.object({ environmentId: z.literal("local"), cwd: z.literal("/work"),
              runtimeWorkspaceRoots: z.tuple([z.literal("/work")]) })]).safeParse(started.thread.environments).success
              : !resume && started.thread.environments.length > 0)) {
          throw new ProviderError("context_changed");
        }
        if (started.model !== model) throw new Error("经营分析模型不匹配");
        expected = 3;
        threadId = started.thread.id;
        const content: ({ type: "text"; text: string } | { type: "image"; url: string })[] = [{ type: "text", text: options.prompt }];
        for (const url of options.images ?? []) content.push({ type: "image", url });
        send({ id: 3, method: "turn/start", params: { threadId, input: content, environments: options.native && !options.workspace ? [] : undefined } });
      } else if (id === 3) {
        expected = undefined;
        turnId = checked(turnStarted, result).turn.id;
        if (pendingUserTurn !== undefined && pendingUserTurn !== turnId) throw new Error("经营分析消息不属于当前回合");
        await cancellable(options.started(threadId, turnId));
        if (!signal.aborted) allowProvider();
      } else if (method === "item/started" || method === "item/completed") {
        const event = checked(itemEvent, params);
        // 原生用户消息通知可先于 turn/start 回执抵达。只记下待核对编号，不提前登记或出站。
        if (expected === 3 && event.threadId === threadId && event.item.type === "userMessage" &&
            (pendingUserTurn === undefined || pendingUserTurn === event.turnId)) {
          pendingUserTurn = event.turnId;
          continue;
        }
        if (!belongs(event)) throw new Error("经营分析消息不属于当前回合");
        if (options.workspace && method === "item/started" && ["commandExecution", "imageView"].includes(event.item.type)) {
          calls.add(event.item.id);
        }
        answer.record(event.item, calls.size, method === "item/completed");
      } else if (method === "item/agentMessage/delta") {
        const event = checked(messageDelta, params);
        if (!belongs(event)) throw new Error("经营分析正文不属于当前回合");
        const text = answer.append(event.itemId, event.delta);
        if (text) await cancellable(options.delta(text));
      } else if (method === "thread/tokenUsage/updated") {
        // 恢复时会重放历史用量，持久线程只按本轮提供方的实际结算累计。
        if (options.native) continue;
        const event = checked(usage, params);
        if (!belongs(event)) throw new Error("经营分析用量不属于当前回合");
        await cancellable(options.usage(event.tokenUsage.total.inputTokens, event.tokenUsage.total.outputTokens));
      } else if (method === "turn/completed") {
        const event = checked(completed, params);
        if (!turnId || event.threadId !== threadId || event.turn.id !== turnId || event.turn.status !== "completed") {
          throw new Error("经营分析回合未成功完成");
        }
        return answer.finish(event.turn.items, calls.size);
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
