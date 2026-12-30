/** 应用工厂后台执行。搭建只读试用项目，发布由目录任务单独授权，不依赖模型或浏览器。 */
import { randomUUID } from "node:crypto";
import { canGenerate, sqlSocket } from "@/config/factory-sql";
import { sqlBuildMs, sqlEditMs } from "@/config/factory-sql-budget";
import { RequestError } from "@/server/request";
import { renew } from "./repository";
import { claimProject, finishProject, projectRefs, type SqlJob } from "./sql-repository";
import { createSqlRuntime, type SqlRuntime } from "./sql-runtime";
import { generateSql } from "./sql-agent";
import { sqlPage } from "./sql-html";
import { cleanUploads, forgetUpload, readAttempt, saveAttempt as storeAttempt, takeUpload } from "./sql-uploads";

/** 确认发布时才对最新营业库执行一致性复制。检查完成前不更改目录或旧库。 */
async function release(job: SqlJob, runtime: SqlRuntime, report: (stage?: string) => void, signal: AbortSignal): Promise<void> {
  const d = job.app.data;
  if (!d.draft || !d.draft.checks.length) throw new RequestError(409, "请先完成草稿试用检查。");
  report(d.live ? "正在备份最新营业记录并升级" : "正在创建空白营业库");
  const version = await runtime.publish({ draft: d.draft.ref, digest: d.draft.digest, base: d.live?.ref }, signal);
  if (version.digest !== d.draft.digest) throw new RequestError(409, "项目检查结果已过期。");
  report("正在验证营业入口");
  const home = await sqlPage(runtime, version.ref, { path: "/index.sql", method: "GET" }, "", "", signal);
  if (home.status !== 200) throw new RequestError(422, "营业入口检查未通过，原有版本没有变化。");
  report("正在启用新版本");
  d.backup = d.live;
  d.live = { ...d.draft, ...version };
  d.versions.push({ title: d.live.title, version: d.versions.length + 1 });
  if (!d.active) d.activatedAt = Date.now();
  d.active = true;
  d.undo = null;
}

/** 一个任务驱动一次原生回合，临时文件和浏览器不接触营业数据。 */
async function build(job: SqlJob, runtime: SqlRuntime, report: (stage?: string) => void, signal: AbortSignal): Promise<void> {
  const d = job.app.data;
  const last = d.history.at(-1);
  if (!last || last.role !== "user") throw new RequestError(422, "缺少本次开发需求。");
  report("正在读取需求和已有草稿");
  const material = last.files.length ? await takeUpload(job.task.id) : undefined;
  const draft = await generateSql({
    runtime, prompt: last.text, material, current: d.draft?.ref, recent: d.history.slice(-7, -1),
    signal, authorize: report, progress: report, attempt: await readAttempt(d.attempt),
    /** 失败改动放入短期工作区，不替换当前可以使用的版本。 */
    async saveAttempt(files): Promise<void> {
      report();
      const id = randomUUID();
      await storeAttempt(id, files);
      d.attempt = id;
    },
  });
  report("正在保存已检查的应用");
  d.undo = d.draft ? { draft: d.draft, history: d.history.slice(0, -1) } : null;
  d.draft = draft;
  d.attempt = undefined;
  d.history.push({ role: "assistant", text: draft.summary, files: [] });
}

/** 轮询与原有任务共享运行槽；心跳失效后停止工具执行，目录事务拒绝迟到结果。 */
export async function advanceProject(): Promise<boolean> {
  const socket = sqlSocket();
  if (!socket) return false;
  const job = claimProject();
  if (!job) return false;
  const runtime = createSqlRuntime(socket);
  const cancel = new AbortController();
  const { app, task } = job;
  const publish = task.action === "publish";
  const limit = publish ? 60_000 : (task.action === "create" ? sqlBuildMs : sqlEditMs) + 20_000;
  const timeout = AbortSignal.timeout(limit);
  const signal = AbortSignal.any([cancel.signal, timeout]);
  /** 每次工具或模型出站前和心跳续租时，复核授权及运行策略。 */
  function report(stage = task.stage): void {
    signal.throwIfAborted();
    if (!publish && !canGenerate(app.shopId)) throw new RequestError(503, "当前门店暂时无法搭建应用。");
    task.stage = stage;
    if (!renew({ app, task }, stage)) cancel.abort();
    signal.throwIfAborted();
  }
  const heartbeat = setInterval(/** 心跳失败时主动中断下游请求。 */ () => {
    try { report(); } catch { cancel.abort(); }
  }, 1500);
  try {
    console.info("[应用工厂] 开始项目任务", task.action, task.id);
    if (publish) await release(job, runtime, report, signal);
    else await build(job, runtime, report, signal);
    report();
    if (finishProject(job)) console.info("[应用工厂] 已提交项目版本", task.action, task.id);
  } catch (error) {
    const message = error instanceof RequestError ? error.message : timeout.aborted ? "执行超时，请重新尝试。"
      : publish ? "未能升级应用，原有营业数据已保留。请核对迁移兼容性与运行服务。" : "生成未完成，请核对模型与运行服务后重试。";
    if (finishProject(job, message)) console.warn("[应用工厂] 项目未切换", task.id, task.stage,
      error instanceof Error ? error.stack?.match(/^ +at .+$/gm)?.slice(0, 4) : null);
  } finally {
    clearInterval(heartbeat);
    if (!publish) await forgetUpload(task.id);
  }
  return true;
}

/** 以目录引用为准回收孤立版本，运行服务另设保护期，避免误删尚未提交的候选版本。 */
export async function sweepProjects(): Promise<void> {
  const socket = sqlSocket();
  if (!socket) return;
  await cleanUploads();
  const n = await createSqlRuntime(socket).prune(projectRefs());
  if (n) console.info("[应用工厂] 已回收未引用版本", n);
}
