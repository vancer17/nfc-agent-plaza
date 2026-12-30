/** B2 使用 AI SDK 原生工具循环按需读取门店资料。写作模型直接提交回复，不执行对外动作。 */
import "server-only";
import { createAlibaba } from "@ai-sdk/alibaba";
import {
  APICallError, InvalidResponseDataError, InvalidToolInputError, JSONParseError,
  NoContentGeneratedError, NoOutputGeneratedError, NoSuchToolError, stepCountIs, tool, ToolChoiceViolationError,
  ToolLoopAgent, TypeValidationError, type LanguageModelCallEndEvent, type PrepareStepResult, type StepResult, type ToolSet,
} from "ai";
import { RequestError } from "@/server/request";
import type { B2ServerConfig } from "./config";
import { loadB2Instructions } from "./instructions";
import { b2SubmissionSchema, type B2Delivery } from "./delivery";
import {
  B2_FEEDBACK_EXCERPT, B2_FEEDBACK_WINDOW, B2_STORE_ITEM_LIMIT, examplesQuerySchema, feedbackQuerySchema, storeQuerySchema,
  type B2GenerationInput, type ExamplesQuery, type FeedbackQuery, type FeedbackResult,
  type ReplyExample, type StoreContext, type StoreQuery,
} from "./context";

/** 单份回执能容纳四篇 4000 字中文稿，重复查询另受本轮累计预算约束。 */
const RECEIPT_BYTES = 64 * 1024;
/** 只计只读工具返回的序列化内容，不重复扣减原评或回复。 */
const TOTAL_RECEIPT_BYTES = 96 * 1024;
const FAILURES = {
  /** 缺少服务端凭据，调用前即停止。 */
  model_not_configured: { status: 503, message: "回复生成服务尚未配置，可直接编辑回复或稍后重试。" },
  /** 部署遗漏静态指令时不允许无约束运行。 */
  instructions_unavailable: { status: 503, message: "暂时无法加载回复指引，请联系管理员检查部署。已保留当前草稿。" },
  /** 供应商拒绝凭据或无调用权限，重试无法修复。 */
  model_auth: { status: 503, message: "回复生成服务的授权不可用，请联系管理员检查配置。已保留当前草稿。" },
  /** 连接故障、限流或供应商暂时无法响应，允许队列退避。 */
  model_transient: { status: 503, message: "回复生成服务暂时繁忙，已保留当前草稿，请稍后重试。" },
  /** 配置问题或未能确认可重试的服务故障。 */
  model_unavailable: { status: 503, message: "回复生成服务暂时不可用，已保留当前草稿，可以稍后重试。" },
  /** 写作和查询往返共用时限。 */
  model_timeout: { status: 504, message: "这次生成等待时间较长，已保留补充内容和草稿，请重试。" },
  /** 资料查询失败或超过可传输范围。 */
  material_unavailable: { status: 503, message: "暂时无法核对回复资料，已保留补充内容和草稿，请稍后重试。" },
  /** 模型未按本轮授权和交付契约提交。 */
  invalid_reply: { status: 502, message: "这次未能生成完整回复，当前草稿未被替换，请重试。" },
  /** 写作模型明确表示无法成稿，不以其他内容补位。 */
  reply_declined: { status: 502, message: "这次未能成稿，已保留原稿和补充内容，请核对后重试。" },
  /** 经营者中止或本轮授权失效。 */
  cancelled: { status: 499, message: "本次生成已停止，已保留当前草稿。" },
} as const;

/** 提供安全的业务错误，原始模型异常不得返回浏览器或写入任务正文。 */
export class B2GenerationError extends RequestError {
  /** 将受控原因映射为可展示的状态和说明。 */
  constructor(readonly code: keyof typeof FAILURES, readonly needsHuman = false) {
    super(FAILURES[code].status, FAILURES[code].message);
  }
}

/** 只按 SDK 类型、供应商状态和连接标记分流，不解析自由文本或泄露供应商响应。 */
function generationFailure(error: unknown): B2GenerationError {
  if (error instanceof B2GenerationError) return error;
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    if (status === 401 || status === 403) return new B2GenerationError("model_auth");
    if (status === 408 || status === 504) return new B2GenerationError("model_timeout");
    if (status !== undefined && status >= 200 && status < 300) return new B2GenerationError("invalid_reply");
    if (error.isRetryable && (status === undefined || [429, 500, 502, 503].includes(status))) {
      return new B2GenerationError("model_transient");
    }
  }
  if (ToolChoiceViolationError.isInstance(error) || InvalidToolInputError.isInstance(error) || NoSuchToolError.isInstance(error)
    || NoOutputGeneratedError.isInstance(error) || NoContentGeneratedError.isInstance(error) || JSONParseError.isInstance(error)
    || InvalidResponseDataError.isInstance(error) || TypeValidationError.isInstance(error)) {
    return new B2GenerationError("invalid_reply");
  }
  return new B2GenerationError("model_unavailable");
}

/** 只在进程内复用静态中文指令，失败后允许下一次请求重新加载。 */
let instructions: ReturnType<typeof loadB2Instructions> | undefined;

/** 只保留每次模型请求的工具和用量，未报告的计量值不填零。 */
export interface B2ModelCall {
  tools: string[];
  input: number | null;
  output: number | null;
  cached: number | null;
}

/** SDK 的 toolResults 只含成功回执，失败和待审批也必须阻断续答与提交。 */
function completed(step: StepResult<ToolSet>): boolean {
  if (step.finishReason !== "stop" && step.finishReason !== "tool-calls") return false;
  for (const part of step.content) {
    if (part.type === "tool-error" || part.type === "tool-approval-request") return false;
  }
  return true;
}

/** 遇到未注册工具、非法参数或失败回执即停止，不让 SDK 将错误作为资料继续请求。 */
function invalidToolStep({ steps }: { steps: StepResult<ToolSet>[] }): boolean {
  const last = steps.at(-1);
  if (!last || !completed(last) || last.toolCalls.length !== last.toolResults.length) return true;
  for (const call of last.toolCalls) {
    if (call.invalid || call.providerExecuted) return true;
  }
  return false;
}

/** 原生 ToolLoopAgent 负责模型与只读工具的循环；结果持久化由 API 的任务租约负责。 */
export async function generateB2Reply(
  input: B2GenerationInput,
  config: B2ServerConfig,
  calls: B2ModelCall[] = [],
): Promise<B2Delivery> {
  const { materials, findRelatedFeedback } = input;
  /** 记录本次模型请求，续答按真实调用次数分别计量。 */
  function startCall(): void {
    calls.push({ tools: [], input: null, output: null, cached: null });
  }

  /** 供应商可能缺少缓存统计，SDK 对其补零时仍需保留“未提供”的语义。 */
  function endCall({ usage, content }: LanguageModelCallEndEvent): void {
    const call = calls.at(-1);
    if (!call) return;
    call.input = usage.inputTokens ?? null;
    call.output = usage.outputTokens ?? null;
    const details = usage.raw?.prompt_tokens_details;
    if (details && typeof details === "object" && "cached_tokens" in details && typeof details.cached_tokens === "number") {
      call.cached = details.cached_tokens;
    }
    for (const part of content) {
      if (part.type === "tool-call") call.tools.push(part.invalid || part.dynamic || part.providerExecuted ? "invalid" : part.toolName);
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(/** 超时停止本轮，保留首个中止原因。 */ (): void => {
    controller.abort(new B2GenerationError("model_timeout"));
  }, config.timeoutMs);
  /** 将上游取消和运行失效传递到整轮 SDK 调用。 */
  const cancel = (): void => controller.abort(
    input.signal?.reason instanceof B2GenerationError ? input.signal.reason : new B2GenerationError("cancelled"),
  );
  if (input.signal?.aborted) cancel();
  else input.signal?.addEventListener("abort", cancel, { once: true });

  /** SDK 会把工具异常回填给模型。撤权与查询异常都应中止整轮，并隐藏底层错误。 */
  function stopReading(error: unknown): never {
    const revoked = error instanceof RequestError && [403, 404, 409].includes(error.status);
    const failure = new B2GenerationError(revoked ? "cancelled" : "material_unavailable");
    controller.abort(failure);
    throw failure;
  }

  /** 首次出站、取数及每轮续答前均复核运行有效性。 */
  function assertActive(): void {
    controller.signal.throwIfAborted();
    try {
      if (!input.isActive()) cancel();
    } catch (error) {
      stopReading(error);
    }
    controller.signal.throwIfAborted();
  }

  let remaining = TOTAL_RECEIPT_BYTES;
  /** 仓储在同一读事务中校验授权并取数，出站前按实际 UTF-8 回执扣减额度。 */
  function readMaterial<T>(read: () => T): T {
    assertActive();
    try {
      const value = read();
      const size = Buffer.byteLength(JSON.stringify(value));
      if (size > RECEIPT_BYTES || size > remaining) throw new Error("本轮资料超过回执预算。");
      remaining -= size;
      return value;
    } catch (error) {
      stopReading(error);
    }
  }

  try {
    controller.signal.throwIfAborted();
    if (!config.apiKey) throw new B2GenerationError("model_not_configured");
    instructions ??= loadB2Instructions().catch(/** 部署资料暂不可读时不永久缓存失败。 */ (): never => {
      instructions = undefined;
      throw new B2GenerationError("instructions_unavailable");
    });
    const prompt = await instructions;
    const alibaba = createAlibaba({ apiKey: config.apiKey, baseURL: config.baseUrl });
    const agent = new ToolLoopAgent({
      id: "b2-review-reply",
      model: alibaba(config.model),
      instructions: prompt,
      onLanguageModelCallStart: startCall,
      onLanguageModelCallEnd: endCall,
      maxRetries: 0,
      providerOptions: { alibaba: { enableThinking: false, parallelToolCalls: false } },
      temperature: 0.3,
      maxOutputTokens: 2400,
      // 百炼的 JSON Object 与工具并用时可能返回标量；用原生函数参数提交结构化结果。
      toolChoice: "required",
      toolCallConcurrency: 1,
      stopWhen: [stepCountIs(config.maxSteps), invalidToolStep],
      /** 复核运行权限，耗尽查询步数后只允许提交。 */
      prepareStep: ({ stepNumber }: { stepNumber: number }): PrepareStepResult<Pick<ToolSet, "submitReply">> => {
        assertActive();
        return stepNumber >= config.maxSteps - 1
          ? { activeTools: ["submitReply"], toolChoice: { type: "tool", toolName: "submitReply" } }
          : undefined;
      },
      tools: {
        submitReply: tool({
          description: "提交给商家确认的回复，不发送。",
          inputSchema: b2SubmissionSchema,
        }),
        getStoreReplyContext: tool({
          description: `本店当前配置，不证明过往情况。空值为未填，空列表为未匹配。项目按配置顺序取前 ${B2_STORE_ITEM_LIMIT} 项，hasMoreItems 表示还有匹配。`,
          inputSchema: storeQuerySchema,
          /** 只读本轮授权的公开字段，标注商家配置来源。 */
          execute: async (query: StoreQuery): Promise<StoreContext & { source: string }> => readMaterial(
            /** 将来源标记计入本次出站预算。 */ (): StoreContext & { source: string } =>
              ({ source: "门店资料（商家配置）", ...input.readStore(query) }),
          ),
        }),
        getReplyExamples: tool({
          description: "只参考本店口吻。优先指定样例，未指定仍可查同来源的实际回复或旧确认稿，平台限同平台。",
          inputSchema: examplesQuerySchema,
          /** 只提供样例正文和类别，历史原评留在应用内。 */
          execute: async (query: ExamplesQuery): Promise<ReplyExample[]> => readMaterial(
            /** 按需查询同源样例。 */ (): ReplyExample[] => input.readExamples(query),
          ),
        }),
        ...(findRelatedFeedback && {
          findRelatedFeedback: tool({
            description: `供商家比较本店最近 ${B2_FEEDBACK_WINDOW} 条其他有评分的店内反馈。实查 scanned 条，命中 matched 条，返回 returned 条。片段最多 ${B2_FEEDBACK_EXCERPT} 字，不能转述原话。多次命中不可相加或认定为投诉，未命中不排除其他说法。`,
            inputSchema: feedbackQuerySchema,
            /** 仅仓储为本轮提供检索权限时注册，片段只用于起草端的有限比较。 */
            execute: async (query: FeedbackQuery): Promise<FeedbackResult> => readMaterial(
              /** 查询本店有限样本。 */ (): FeedbackResult => findRelatedFeedback(query),
            ),
          }),
        }),
      },
    });
    const result = await agent.generate({ prompt: JSON.stringify(materials), abortSignal: controller.signal });
    controller.signal.throwIfAborted();
    // 末步按全部调用校验唯一性。提交工具没有执行函数，不接收供应商代执行或附带的结果。
    const step = result.finalStep;
    const call = step.toolCalls[0];
    if (!completed(step) || !call || step.toolCalls.length !== 1 || call.invalid || call.dynamic || call.providerExecuted
      || call.toolName !== "submitReply" || step.toolResults.length !== 0) throw new B2GenerationError("invalid_reply");
    const { draft } = call.input;
    if (draft === null) throw new B2GenerationError("reply_declined", call.input.needsHuman);
    return { ...call.input, draft };
  } catch (error) {
    throw generationFailure(controller.signal.reason ?? error);
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", cancel);
  }
}
