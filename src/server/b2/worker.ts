/** B2 进程级后台执行器。领取、生成和提交相互分离，关闭页面不会中止后台起草。 */
import "server-only";
import { B2GenerationError } from "./generate";
import { claimB2Draft, releaseB2Draft } from "./queue";
import { B2_POLL_MS, B2RunWarning, b2FailureFrames, runB2Reply } from "./run";

/** 每次推进一条待起草记录。所有模型访问均在 SQLite 事务外，取消后的结果由租约拒绝。 */
export async function advanceB2Draft(): Promise<boolean> {
  const claim = claimB2Draft();
  if (!claim) return false;
  const { owner, task } = claim;
  try {
    await runB2Reply(owner, task, { queueWaitMs: claim.queueWaitMs });
  } catch (error) {
    const modelError = error instanceof B2GenerationError;
    const transient = modelError && (error.code === "model_timeout" || error.code === "model_transient");
    releaseB2Draft(claim, modelError ? error.message : "起草未完成，请手动重试。", transient,
      error instanceof B2RunWarning ? error.verifyStore : undefined);
  }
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
    void advanceB2Draft().catch(/** 领取或释放失败时只记故障位置，持续失败时限频。 */ (error: unknown): void => {
      if (Date.now() - lastError < 60_000) return;
      lastError = Date.now();
      console.error("[B2] 回复队列异常", b2FailureFrames(error));
    });
  }
  host.b2WorkerTimer = setInterval(poll, B2_POLL_MS);
  host.b2WorkerTimer.unref();
  poll();
}
