/**
 * B1 独立执行进程入口。仅装配服务配置、任务槽和退出信号，
 * 业务库、商户数据目录及 Web 的登录态均不在此进程内打开。
 */
import { getB1WorkerConfig } from "../../src/config/runtime.ts";
import { runWorker } from "../../src/server/b1/executor.ts";

const shutdown = new AbortController();
/** 终止长轮询和在途任务，等待沙箱与最后的运行回执收尾。 */
function stop(): void {
  shutdown.abort();
}

process.once("SIGTERM", stop);
process.once("SIGINT", stop);
try {
  const config = getB1WorkerConfig();
  console.info("[B1] 经营分析执行进程启动", { concurrency: config.concurrency, model: config.model });
  await runWorker(config, shutdown.signal);
  console.info("[B1] 经营分析执行进程已停止");
} catch (error) {
  // 原始配置异常可能包含敏感输入，只记录异常类别及定位帧。
  console.error("[B1] 经营分析执行进程启动失败", error instanceof Error ? error.name : "unknown",
    error instanceof Error ? error.stack?.match(/^ +at .+$/gm)?.slice(0, 5) : undefined);
  process.exitCode = 1;
} finally {
  process.removeListener("SIGTERM", stop);
  process.removeListener("SIGINT", stop);
}
