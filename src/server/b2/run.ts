/**
 * B2 详情改写和后台起草共用的运行边界。等待供应商时轮询数据库授权，
 * 审校成功后由仓储在事务内复核租约和依据，按最终写入结果记录本轮用量。
 */
import "server-only";
import { b2TaskRisk, type B2Task } from "@/domain/b2/schema";
import { RequestError } from "@/server/request";
import { getB2ServerConfig } from "./config";
import { B2GenerationError, generateB2Reply, type B2ModelCall } from "./generate";
import { finishB2Run, getB2GenerationContext } from "./repository";

/** 队列扫描和在途撤权检查共用轮询间隔，单位为毫秒。 */
export const B2_POLL_MS = 1500;

/** 仅合法拒稿可携带核实信号。失败写入在原事务内重新检查本轮实际使用的资料。 */
export class B2RunWarning extends B2GenerationError {
  /** 不传递候选正文和模型说明，复核函数限本次写入使用。 */
  constructor(readonly verifyStore: ReturnType<typeof getB2GenerationContext>["verifyStore"]) {
    super("review_rejected", true);
  }
}

/** 详情传入请求取消信号，后台另记录本次到期可领取后的等待时长。 */
interface RunOptions {
  signal?: AbortSignal;
  queueWaitMs?: number;
}

/** 异常消息可能包含供应商原文或业务数据。只取本地调用位置，限制每次失败的日志体积。 */
export function b2FailureFrames(error: unknown): string[] {
  if (!(error instanceof Error) || !error.stack) return [];
  const frames: string[] = [];
  for (const line of error.stack.split("\n").slice(error.message.split("\n").length)) {
    if (line.startsWith("    at ")) frames.push(line.trim().slice(0, 240));
    if (frames.length === 6) break;
  }
  return frames;
}

/** 根据当前凭证取写作资料，合并取消信号，提交独立审校通过的结果。 */
export async function runB2Reply(
  owner: string, task: B2Task, { signal, queueWaitMs }: RunOptions,
): Promise<B2Task> {
  const started = Date.now();
  const calls: B2ModelCall[] = [];
  const controller = new AbortController();
  let guard: NodeJS.Timeout | undefined;
  let verify: B2RunWarning["verifyStore"] | undefined;
  let outcome = "delivered";
  let requiresVerification: boolean | undefined;
  let frames: string[] | undefined;
  try {
    const { verifyStore, ...context } = getB2GenerationContext(owner, task);
    verify = verifyStore;
    guard = setInterval(
      /** 请求等待期间复核人工接管、设置更新、取消和到期。 */
      (): void => {
        try {
          if (!context.isActive()) controller.abort();
        } catch {
          controller.abort(new B2GenerationError("material_unavailable"));
        }
      },
      B2_POLL_MS,
    );
    guard.unref?.();
    const result = await generateB2Reply({
      ...context, signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    }, getB2ServerConfig(), calls);
    const saved = finishB2Run(owner, task.id, context.runId, result, verifyStore);
    // 仅已提交的交付计入核实率，日志不含风险原因、原评或商家资料。
    requiresVerification = Boolean(b2TaskRisk(saved));
    return saved;
  } catch (error) {
    outcome = error instanceof B2GenerationError ? error.code
      : error instanceof RequestError ? "request_" + error.status : "internal_error";
    if (outcome === "internal_error" || outcome === "model_unavailable" || outcome === "instructions_unavailable") {
      frames = b2FailureFrames(error);
    }
    if (error instanceof B2GenerationError && error.code === "review_rejected" && error.needsHuman &&
        verify && !signal?.aborted && !controller.signal.aborted) throw new B2RunWarning(verify);
    throw error;
  } finally {
    clearInterval(guard);
    // 每次尝试只汇总一次。模型阶段成功但租约或资料已失效时，不记为已交付。
    const event = JSON.stringify({
      runId: task.run?.id, requestId: task.request?.id ?? task.automation?.batchId ?? task.id,
      entry: task.request ? "detail" : task.automation?.batchId ? "batch" : "auto",
      attempt: task.automation?.attempts, queueWaitMs, durationMs: Date.now() - started, outcome, requiresVerification, calls, frames,
    });
    if (outcome === "delivered" || outcome === "cancelled") console.info("[B2] 回复执行", event);
    else console.warn("[B2] 回复执行", event);
  }
}
