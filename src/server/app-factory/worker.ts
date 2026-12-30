/**
 * 工厂进程内的任务调度入口。数据库决定执行归属和提交权，关闭页面不会终止任务。
 * 领取、工具调用和回执提交分离，失去租约后丢弃任何迟到的变更。
 */
import { factoryVisible, sqlSocket } from "@/config/factory-sql";
import { advanceProject, sweepProjects } from "./sql-worker";
import { factoryConfigured } from "@/config/factory-baserow";
import { RequestError } from "@/server/request";
import { claim, finish, renew, type Assignment } from "./repository";
import { planFactory } from "./agent";
import { factoryStorage } from "./baserow";
import { checkDraft, publish, syncDraft } from "./build";
import { revise } from "./lifecycle";

/** 将真实的工具进度写入当前任务。定时续租同时检查停止请求。 */
async function execute(job: Assignment): Promise<void> {
  const { app, task } = job;
  const cancel = new AbortController();
  const timeout = AbortSignal.timeout(240_000);
  const signal = AbortSignal.any([cancel.signal, timeout]);
  /** 业务操作前即时复核，失权或超时后不能继续向模型或表服务发起后续动作。 */
  function report(stage = task.stage): void {
    signal.throwIfAborted();
    task.stage = stage;
    if (!renew(job, stage)) {
      cancel.abort();
      signal.throwIfAborted();
    }
  }
  const heartbeat = setInterval(/** 切换门店归属或主动停止后终止外部调用。 */ (): void => {
    try { report(); }
    catch { cancel.abort(); }
  }, 1500);
  try {
    console.info("[应用工厂] 开始任务", { id: app.id, action: task.action, task: task.id });
    const storage = factoryStorage(signal);
    const before = app.data.spec;
    switch (task.action) {
      case "create":
        report("创建独立试用表");
        await syncDraft(storage, app, before, report);
        break;
      case "modify": {
        report("理解修改要求，核对原有字段");
        const next = await planFactory({
          prompt: task.prompt, current: before, recent: app.data.history, signal, authorize: report,
        });
        report("确认修改保留已有记录");
        revise(app, next, task.prompt);
        await syncDraft(storage, app, before, report);
        break;
      }
      case "check":
      case "repair":
        await checkDraft(storage, app, task.action === "repair", report);
        break;
      case "publish":
        await publish(storage, app, report);
        break;
    }
    signal.throwIfAborted();
    if (finish(job)) console.info("[应用工厂] 任务已提交", { id: app.id, action: task.action, task: task.id });
  } catch (error) {
    const message = error instanceof RequestError ? error.message : timeout.aborted
      ? "执行超时，请核对当前结果后重试。" : "未能完成任务，请检查数据服务及应用配置后重试。";
    if (finish(job, message)) {
      console.warn("[应用工厂] 任务中断", { task: task.id, action: task.action,
        error: error instanceof Error ? error.name : "unknown",
        frames: error instanceof Error ? error.stack?.match(/^ +at .+$/gm)?.slice(0, 4) : undefined });
    }
  } finally { clearInterval(heartbeat); }
}

/** 单次只推进一个任务，提供给服务轮询与独立集成测试。 */
export async function advanceFactory(): Promise<boolean> {
  const job = claim();
  if (!job) return false;
  await execute(job);
  return true;
}

const host = globalThis as typeof globalThis & { factoryTimer?: NodeJS.Timeout };

/** 未配置的站点不创建计时器，不打开工厂表，也不改变已有服务的并发数。 */
export function startFactoryWorker(): void {
  if (host.factoryTimer || !factoryVisible()) return;
  let nextSweep = 0;
  let lastError = 0;
  /** 工具超时、取消与落库由任务独立托管；进程轮询只负责受理与异常限频。 */
  function tick(): void {
    const tasks: Promise<unknown>[] = [];
    if (factoryConfigured()) tasks.push(advanceFactory());
    if (sqlSocket()) {
      tasks.push(advanceProject());
      if (Date.now() >= nextSweep) {
        nextSweep = Date.now() + 10 * 60_000;
        tasks.push(sweepProjects());
      }
    }
    void Promise.all(tasks).catch(/** 轮询异常禁止输出配置内容。 */ (error: unknown): void => {
      if (Date.now() - lastError < 60_000) return;
      lastError = Date.now();
      console.error("[应用工厂] 队列异常", error instanceof Error ? error.name : "unknown");
    });
  }
  host.factoryTimer = setInterval(tick, 1000);
  host.factoryTimer.unref();
  console.info("[应用工厂] 后台队列已启动");
}
