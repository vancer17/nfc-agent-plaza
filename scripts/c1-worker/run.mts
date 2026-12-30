/** 商户创作队列进程。持有独占服务锁的单实例按顺序处理，不在 Web 请求中运行模型和 FFmpeg。 */
import { DatabaseSync } from "node:sqlite";
import { access, lstat, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { activeJob, authorizedShop, claimJob, failJob, finishJob, heartbeat, jobHistory,
  jobMaterials, recoverInterrupted, reportJob, revisionContext, type Job } from "../../src/server/c1/jobs.ts";
import { initializeStudio, turnInput } from "../../src/server/c1/storage.ts";
import { checkEngine, inspectOutput, runEngine, type Creation, type Runtime } from "./engine.mts";

/** 部署时单独配置创作模型和私有卷，不继承 Web 的其他凭据。 */
function required(key: string): string {
  const value = process.env[key]?.trim();
  if (!value) throw new Error("缺少创作进程配置 " + key);
  return value;
}

process.umask(0o077);
const home = resolve(required("C1_STORYLINE_HOME"));
const root = resolve(required("A2_DATA_DIR"));
const runtime: Runtime = {
  home, scripts: resolve(import.meta.dirname, "../c1-storyline"),
  environment: {
    NODE_ENV: "production", PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: "/tmp", TMPDIR: "/tmp", PYTHONDONTWRITEBYTECODE: "1",
    OPENBLAS_NUM_THREADS: "2", OMP_NUM_THREADS: "2", C1_STORYLINE_HOME: home,
    C1_MODEL_API_KEY: required("C1_MODEL_API_KEY"),
  },
};
for (const key of ["C1_MODEL", "C1_VISION_MODEL", "C1_MODEL_BASE_URL"]) {
  if (process.env[key]) runtime.environment[key] = process.env[key];
}
for (const path of [join(home, ".venv/bin/python"), join(runtime.scripts, "run.py"),
  "/usr/bin/bwrap", "/usr/bin/ffmpeg", "/usr/bin/ffprobe", join(root, "library.sqlite")]) await access(path);
await checkEngine(runtime);
const folder = join(root, "c1");
await mkdir(folder, { recursive: true });
const shops = new DatabaseSync(join(resolve(required("SHOP_DATA_DIR")), "shops.sqlite"), {readOnly:true});
const db = new DatabaseSync(join(root, "library.sqlite"));
db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;");
shops.exec("PRAGMA busy_timeout=5000");
initializeStudio(db);
recoverInterrupted(db);
const shutdown = new AbortController();
for (const signal of ["SIGINT","SIGTERM"]) process.once(signal, /** 正常重启也要回收渲染进程。 */ () => shutdown.abort());

/** 从媒体仓储还原受控路径，排除非正规文件和截断的输入。 */
async function prepare(job: Job, outputDir: string): Promise<Creation> {
  const assets: Creation["assets"] = [];
  for (const asset of jobMaterials(db, job)) {
    const path = join(root, "media", asset.id + (asset.kind === "video" ? ".mp4" : ".webp"));
    const info = await lstat(path);
    if (!info.isFile() || info.size !== asset.bytes) throw new Error("素材不可用");
    assets.push({ id: asset.id, name: asset.name, path });
  }
  const { prompt, assetIds } = turnInput(job);
  const { base, previous, reference } = revisionContext(db, job);
  const versionRefs: NonNullable<Creation["versionRefs"]> = [];
  for (const item of previous) {
    const dir = join(folder, item.id);
    const snapshot = await lstat(join(dir, "snapshot.json")).catch(/** 不让旧稿缺失影响基础稿。 */ () => null);
    if (snapshot?.isFile()) versionRefs.push({ version: item.version, dir });
  }
  return {
    outputDir, prompt, assets, selectedAssetIds: assetIds, history: jobHistory(db, job),
    reference, versionRefs, baseVersion: base?.version, baseDir: base ? join(folder, base.id) : undefined,
  };
}

/** 停止、超时、门店转属都能撤回当前任务，未提交的工作目录随即回收。 */
async function execute(job: Job): Promise<void> {
  const outputDir = join(folder, job.id);
  const controller = new AbortController();
  const timeout = AbortSignal.timeout(600_000);
  const signal = AbortSignal.any([controller.signal, timeout, shutdown.signal]);
  let retained = false;
  /** 在创作期间复查授权，停止操作不必等待模型结束。 */
  function check(): void {
    if (!activeJob(db, job.id) || !authorizedShop(shops, job)) controller.abort();
  }
  const monitor = setInterval(check, 1000);
  try {
    check();
    signal.throwIfAborted();
    await mkdir(outputDir);
    const input = await prepare(job, outputDir);
    console.info("[C1] 开始创作", job.id, input.assets.length);
    await runEngine(runtime, input, signal, /** 仅传递预设的原生节点说明。 */ message => {
      reportJob(db, job, message);
      console.info("[C1] 创作进度", job.id, message);
    });
    const { reply, info } = await inspectOutput(input);
    await rm(join(outputDir, "request.json"), { force: true });
    check();
    signal.throwIfAborted();
    retained = finishJob(db, job, reply, info) && !!info;
    console.info("[C1] 任务结束", job.id, retained ? "成片" : "无新版本");
  } catch (error) {
    if (!activeJob(db, job.id)) return;
    console.error("[C1] 本次任务未交付", job.id, error instanceof Error ? error.name : "异常");
    failJob(db, job, timeout.aborted ? "创作等待超时，请简化要求后再试。"
      : controller.signal.aborted ? "门店状态发生变化，请重新打开工作台。"
      : "本次未生成可用的成片，已有作品未改变。可以重新发送或更换素材。");
  } finally {
    clearInterval(monitor);
    if (!retained) await rm(outputDir, { recursive: true, force: true });
  }
}

heartbeat(db);
const timer = setInterval(/** 定期标记可接单。 */ () => heartbeat(db), 8000);
console.info("[C1] 创作服务已启动");
try {
  while (!shutdown.signal.aborted) {
    const job = claimJob(db);
    if (job) await execute(job);
    else await delay(1000);
  }
} finally {
  clearInterval(timer);
  db.exec("DELETE FROM c1_worker");
  db.close();
  shops.close();
}
