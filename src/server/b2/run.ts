/**
 * B2 详情改写和后台起草共用的运行边界。等待供应商时轮询数据库授权，
 * 审校成功后再由仓储在写事务内验证租约，失败恢复由各自的入口处理。
 */
import "server-only";
import type { B2Task } from "@/domain/b2/schema";
import type { B2ServerConfig } from "./config";
import { generateB2Reply } from "./generate";
import { finishB2Run, getB2GenerationContext } from "./repository";

/** 队列扫描和在途撤权检查共用轮询间隔，单位为毫秒。 */
export const B2_POLL_MS = 1500;

/** 根据当前凭证取起草资料，合并客户端取消和跨进程撤权信号，提交独立审校通过的结果。 */
export async function runB2Reply(
  owner: string, task: B2Task, { config, signal }: { config?: B2ServerConfig; signal?: AbortSignal },
): Promise<B2Task> {
  const { verifyStore, ...context } = getB2GenerationContext(owner, task);
  const controller = new AbortController();
  const guard = setInterval(
    /** 请求等待期间也检查人工接管、设置更新、取消和到期。 */
    (): void => {
      try {
        if (!context.isActive()) controller.abort();
      } catch (error) {
        // 无法核实授权时保守中止，最终写回仍有独立的事务校验。
        console.warn("[B2] 无法核对运行授权", context.runId, error instanceof Error ? error.name : "unknown");
        controller.abort();
      }
    },
    B2_POLL_MS,
  );
  guard.unref?.();
  try {
    const result = await generateB2Reply({
      ...context, signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    }, config);
    return finishB2Run(owner, task.id, context.runId, result, verifyStore);
  } finally {
    clearInterval(guard);
  }
}
