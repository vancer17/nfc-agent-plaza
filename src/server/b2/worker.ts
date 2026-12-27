/** B2 进程级后台执行器。领取、生成和提交相互分离，关闭页面不会中止后台起草。 */
import "server-only";
import { getB2ServerConfig } from "./config";
import { B2GenerationError, generateB2Reply } from "./generate";
import { claimB2Draft, holdsB2Draft, releaseB2Draft } from "./queue";
import { finishB2Run, getB2GenerationContext } from "./repository";

const pollInterval = 1500;

/** 每次推进一条待起草记录。所有模型访问均在 SQLite 事务外，取消后的结果由租约拒绝。 */
export async function advanceB2Draft(): Promise<boolean> {
  const claim = claimB2Draft();
  if (!claim) return false;
  const { owner, task, runId } = claim;
  let guard: NodeJS.Timeout | undefined;
  try {
    const config = getB2ServerConfig();
    if (!config.apiKey) {
      releaseB2Draft(claim, "回复生成服务尚未配置，可直接编辑回复或稍后重试。", false);
      return true;
    }
    const controller = new AbortController();
    if (task.automation?.batchId) {
      guard = setInterval(() => {
        try {
          if (!holdsB2Draft(claim)) controller.abort();
        } catch {
          // 短暂读库失败时等下一轮核对。最终写入一定再次验证运行租约。
        }
      }, pollInterval);
      guard.unref();
    }
    const result = await generateB2Reply({ ...getB2GenerationContext(owner, task), requestId: runId, signal: controller.signal }, config);
    finishB2Run(owner, task.id, runId, result);
  } catch (error) {
    const modelError = error instanceof B2GenerationError;
    const transient = modelError && (error.code === "model_timeout" || error.code === "model_unavailable");
    if (!modelError) console.warn("[B2] 后台起草已失效或无法完成", runId, error instanceof Error ? error.name : "unknown");
    releaseB2Draft(claim, modelError ? error.message : "起草未完成，请手动重试。", transient);
  } finally { clearInterval(guard); }
  return true;
}

/** 开发热重载和多个入口共用进程计时器，运行中的门店数据只由单次调用持有。 */
const host = globalThis as typeof globalThis & { b2WorkerTimer?: NodeJS.Timeout };

/** 由服务启动入口托管，短轮询只领取一条，数据库负责跨进程限流和重启恢复。 */
export function startB2Worker(): void {
  if (host.b2WorkerTimer) return;
  let lastError = 0;
  /** 每次调度都捕获仓储异常，避免瞬态故障终止之后的扫描。 */
  function poll(): void {
    void advanceB2Draft().catch(/** 日志仅记录故障类型，持续失败时限频。 */ (error: unknown): void => {
      if (Date.now() - lastError < 60_000) return;
      lastError = Date.now();
      console.error("[B2] 回复队列异常", error instanceof Error ? error.name : "unknown");
    });
  }
  host.b2WorkerTimer = setInterval(poll, pollInterval);
  host.b2WorkerTimer.unref();
  poll();
}
