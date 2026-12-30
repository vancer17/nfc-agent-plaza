/** 商户创作队列进程。持有独占服务锁的单实例按顺序处理，不在 Web 请求中运行模型和 FFmpeg。 */
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { access, lstat, mkdir, rm, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { activeJob, authorizedShop, claimJob, failJob, finishJob, heartbeat, jobHistory,
  timedLines, previewMaterials, jobMaterials, originalBrief, shopContext, recoverInterrupted, reportJob, revisionContext, type Job } from "../../src/server/c1/jobs.ts";
import { derivedAccess, independentPreview } from "../../src/server/c1/eligibility.ts";
import { variantSettings } from "../../src/server/c1/variants.ts";
import { quoteJob, consumeAuthorization } from "../../src/server/c1/charges.ts";
import { latestMix, computationLimit, computedItems, generationReceipt, generationMessage, generatedMedia, originTask, initializeStudio, turnInput } from "../../src/server/c1/storage.ts";
import { authorizedModels, cloudOptions, PermissionQueryError } from "./bailian.mts";
import type { StudioCapabilities } from "../../src/domain/c1/studio.ts";
import { GenerationDenied, reconcileReceipts, supplyAsset, WaitingOnProvider } from "./receipts.mts";
import { bindProgress, preserveProgress } from "./checkpoints.mts";
import { checkEngine, inspectOutput, runEngine, type Creation, type Runtime } from "./engine.mts";

/** 部署时单独配置创作模型和私有卷，不继承 Web 的其他凭据。 */
function required(key: string): string {
  const value = process.env[key]?.trim();
  if (!value) throw new Error("缺少创作进程配置 " + key);
  return value;
}

process.umask(0o077);
const budget = process.env.C1_GENERATION_BUDGET_FEN?.trim() || "0";
if (!/^\d+$/.test(budget) || !Number.isSafeInteger(Number(budget))) throw new Error("额外生成额度必须是整数分");
const home = resolve(required("C1_STORYLINE_HOME"));
const root = resolve(required("A2_DATA_DIR"));
const runtime: Runtime = {
  home, scripts: resolve(import.meta.dirname, "../c1-storyline"),
  environment: {
    NODE_ENV: "production", PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: "/tmp", TMPDIR: "/tmp", PYTHONDONTWRITEBYTECODE: "1",
    OPENBLAS_NUM_THREADS: "2", OMP_NUM_THREADS: "2", C1_STORYLINE_HOME: home,
    C1_MODEL_API_KEY: process.env.C1_MODEL_API_KEY?.trim() ?? "",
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
const shopRoot = resolve(required("SHOP_DATA_DIR"));
const shops = new DatabaseSync(join(shopRoot, "shops.sqlite"), {readOnly:true});
const db = new DatabaseSync(join(root, "library.sqlite"));
db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;");
shops.exec("PRAGMA busy_timeout=5000");
initializeStudio(db);
const capabilities:StudioCapabilities = {
  assistant: !!runtime.environment.C1_MODEL_API_KEY,
  localSpeech: ["zh","punc","vad"].every(name => existsSync(join(home,"c1-asr",name,"model_quant.onnx"))),
};
db.prepare("INSERT OR REPLACE INTO c1_capabilities(singleton,features) VALUES(1,?)").run(JSON.stringify(capabilities));
await reconcileReceipts(db,folder);
recoverInterrupted(db);
const shutdown = new AbortController();
const workspace = process.env.C1_BAILIAN_WORKSPACE_ID?.trim();
const beijing = !runtime.environment.C1_MODEL_BASE_URL ||
  /^https:\/\/(?:dashscope|[a-z0-9-]+\.cn-beijing\.maas)\.aliyuncs\.com(?:\/|$)/.test(runtime.environment.C1_MODEL_BASE_URL);
const legacy = beijing && capabilities.assistant ? ["illustration","decoration","voice","transition"] : [];
const staging = ["C1_AUDIO_OSS_ID","C1_AUDIO_OSS_SECRET","C1_AUDIO_OSS_BUCKET"].every(key => !!process.env[key]) &&
  existsSync(join(home,".venv/lib/python3.11/site-packages/oss2"));
let available = new Set<string>();
/** 将本机依赖与模型权限合并。百炼明确拒绝某一型号后，下一次刷新前先撤下对应的入口。 */
function publishCapabilities(): void {
  Object.assign(capabilities,cloudOptions(available,staging));
  db.prepare("UPDATE c1_capabilities SET features=? WHERE singleton=1").run(JSON.stringify(capabilities));
}

/** 权限刷新在队列外运行，离线时本地操作照常处理。 */
async function refresh():Promise<void> {
  if (!workspace || !beijing || !runtime.environment.C1_MODEL_API_KEY) return;
  runtime.environment.C1_BAILIAN_WORKSPACE_ID = workspace;
  while (!shutdown.signal.aborted) {
    try {
      available = await authorizedModels(workspace,runtime.environment.C1_MODEL_API_KEY,shutdown.signal,
        process.env.C1_BAILIAN_DEFAULT_MODELS);
      publishCapabilities();
      console.info("[C1] 已核对专属域名模型权限",capabilities.generation, "云端转写", !!capabilities.cloudSpeech);
    } catch (error) {
      if (!shutdown.signal.aborted) {
        available.clear();
        publishCapabilities();
        console.error("[C1] 暂时无法刷新百炼业务空间权限",error instanceof PermissionQueryError ? error.message : "配置或回执异常");
      }
    }
    await delay(300000,undefined,{signal:shutdown.signal}).catch(() => {});
  }
}
for (const signal of ["SIGINT","SIGTERM"]) process.once(signal, /** 正常重启也要回收渲染进程。 */ () => shutdown.abort());

/** 从媒体仓储还原受控路径，排除非正规文件和截断的输入。 */
async function prepare(job: Job, outputDir: string): Promise<Creation> {
  const assets: Creation["assets"] = [];
  for (const asset of jobMaterials(db, job, shops)) {
    const photo = asset.logo !== undefined;
    const path = photo ? join(shopRoot,"photos",asset.id,"detail.webp") : join(root, "media", asset.id + (asset.kind === "video" ? ".mp4" : ".webp"));
    const info = await lstat(path);
    if (!info.isFile() || !info.size || (!photo && info.size !== asset.bytes)) throw new Error("素材不可用");
    const brief = !photo && !asset.id.startsWith("usr_") ? originalBrief(db,shops,job,asset.id) : undefined;
    assets.push({ id: asset.id, name: asset.name, path, brief, logo: asset.logo });
  }
  const { prompt, assetIds, readOnly, publish, speech, sound, onlySelected, batch } = turnInput(job);
  const variant = variantSettings(batch);
  const localVariant = variant && !variant.creative;
  const { base, previous, reference, generated: records, preview } = revisionContext(db, job);
  const film = !localVariant && preview ? {...previewMaterials(db, job), version: preview.version, durationMs:preview.durationMs, path: join(folder, preview.id, "video.mp4")} : undefined;
  if (film && !(await lstat(film.path)).isFile()) throw new Error("预览成片不可用");
  let edit: Creation["speech"];
  if (speech?.action === "transcribe") edit = speech;
  if (speech?.action === "edit") {
    if (!base || base.version !== preview?.version) throw new Error("版本已变更");
    const rows = timedLines(db,job.session,base.version);
    if (rows.length !== speech.lines.length) throw new Error("字幕发生变化");
    edit = {action:"edit",lines:rows.map(/** 时间只来自保存的字幕或识别回执。 */ (line,index) => {
      const replacement = speech.lines[index];
      if (line.id !== replacement.id) throw new Error("字幕引用失效");
      return {...line,text:replacement.text,deleted:replacement.deleted};
    })};
  }
  const music: Creation["music"] = [];
  if (!onlySelected && !readOnly) {
    const original = base && db.prepare("SELECT result->>'$.sound.musicId' AS music FROM c1_turns WHERE id=?").get(base.id);
    const musicId = sound ? sound.musicId : original?.music;
    // 面板操作仅加载目标轨。对话中可比较同一作品已授权的候选曲目。
    const candidates = db.prepare("SELECT * FROM c1_music WHERE session=? ORDER BY rowid DESC").all(job.session);
    if (musicId && !candidates.some(/** 续改时当前的背景轨必须仍在本作品中。 */ item => item.id === musicId))
      throw new Error("配乐已失效");
    for (const item of candidates) {
      if ((sound || speech || localVariant) && item.id !== musicId) continue;
      const id = String(item.id);
      if (!/^music_[0-9a-f-]{36}$/.test(id)) throw new Error("配乐编号无效");
      const path = join(folder,"music",job.session,id+".m4a");
      const file = await lstat(path);
      if (!file.isFile() || file.size !== item.bytes) throw new Error("授权音频缺失");
      music.push({id,path,name:String(item.name),durationMs:Number(item.durationMs)});
    }
  }
  const generated: NonNullable<Creation["generated"]> = [];
  const originals = new Set(assets.map(/** 只信任本轮通过门店和文件校验的原件。 */ item => item.id));
  const access = derivedAccess(db,job.session,originals);
  for (const item of records) {
    if (!access.allowed(item.id)) throw new Error("派生素材已撤回");
    const task = originTask(db, job.session, item.id);
    if (!task || !/^[gc]-[0-9a-f-]{36}$/.test(item.id)) throw new Error("生成素材未授权");
    const path = join(folder, task, "generated", item.id + generatedMedia(item.kind).suffix);
    if (!(await lstat(path)).isFile()) throw new Error("生成素材缺失");
    generated.push({ ...item, path });
    if (item.kind !== "voice" && item.kind !== "effect" && !(item.kind === "decoration" && item.id.startsWith("c-")))
      assets.push({ id: item.id, name: item.name, path });
  }
  const versionRefs: NonNullable<Creation["versionRefs"]> = [];
  for (const item of previous) {
    const dir = join(folder, item.id);
    const snapshot = await lstat(join(dir, "snapshot.json")).catch(/** 不让旧稿缺失影响基础稿。 */ () => null);
    if (snapshot?.isFile()) versionRefs.push({ version: item.version, dir });
  }
  return {
    capabilities:variant ? [] : [...legacy,...(capabilities.generation ?? [])].filter(kind => kind !== "music" || (!onlySelected && music.length < 12)),
    musicPreview:turnInput(job).musicPreview,
    outputLimit:computationLimit - computedItems(db, job.session).length,
    outputDir, prompt, assets: publish || speech?.action === "transcribe" ? [] : assets, generated,
    variant, readOnly, publish, music, sound, preview: film, speech:edit, selectedAssetIds:assetIds, history:speech || localVariant ? [] : jobHistory(db,job),
    reference, versionRefs, baseVersion: base?.version, baseDir: base ? join(folder, base.id) : undefined,
  };
}

/** 停止、超时、门店转属都能撤回当前任务，未提交的工作目录随即回收。 */
async function execute(job: Job): Promise<void> {
  const outputDir = join(folder, job.id);
  const controller = new AbortController();
  const timeout = AbortSignal.timeout(600_000);
  const signal = AbortSignal.any([controller.signal, timeout, shutdown.signal]);
  let retained = false, charge: string | undefined;
  let revision: number | undefined, currentInput: Creation | undefined;
  let stage = "";
  /** 在创作期间复查授权，停止操作不必等待模型结束。 */
  function check(): void {
    try {
      if (!activeJob(db, job.id) || !authorizedShop(shops, job)
        || (revision !== undefined && shopContext(shops, job).revision !== revision)) controller.abort();
    } catch { controller.abort(); }
  }
  const monitor = setInterval(check, 1000);
  try {
    check();
    signal.throwIfAborted();
    const waiting = db.prepare("SELECT charge,deadline FROM c1_polls WHERE turn=?").get(job.id);
    if (waiting && Number(waiting.deadline) < Date.now()) throw new Error("查询超时");
    if (waiting) await rm(outputDir,{recursive:true,force:true});
    await mkdir(outputDir);
    const { revision: current, ...shop } = shopContext(shops, job);
    revision = current;
    const resume = waiting ? "g-"+waiting.charge : turnInput(job).resumeAssetId;
    const ticket = resume ? generationReceipt(db,job.session,resume) : undefined;
    // 独立的纯文生预览只取原单，不加载无关的旧稿或门店素材。
    const independent = ticket && independentPreview(ticket.proposal);
    const input: Creation = independent ? {outputDir,prompt:"",assets:[],selectedAssetIds:[],history:[]} : await prepare(job, outputDir);
    if (!independent && !turnInput(job).onlySelected) input.shop = shop;
    check();
    signal.throwIfAborted();
    const order = resume ?? consumeAuthorization(db, job);
    const speech = turnInput(job).speech;
    if (speech?.action === "transcribe" && speech.cloud) {
      const duration = input.preview?.durationMs;
      if ((!order && !capabilities.cloudSpeech) || !duration || duration > 300000) throw new Error("云端识别暂不可用");
      if (!order) {
        await rm(outputDir,{recursive:true,force:true});
        quoteJob(db,job,{kind:"transcript",description:"仅向百炼发送当前版本的音频，按句识别口播。",
          currency:"CNY",costFen:Math.ceil(Math.ceil(duration/1000)*0.022),spec:{duration}},0);
        return;
      }
      if (typeof order === "string" || order.kind !== "transcript" || order.spec.duration !== duration)
        throw new Error("转写授权不匹配");
      charge = order.assetId;
      reportJob(db,job,"正在云端识别口播…");
      await runEngine(runtime,{outputDir,prompt:"",assets:[],selectedAssetIds:[],history:[],preview:input.preview,
        transcribeCloud:true},signal,()=>{});
      const result = await inspectOutput(input);
      const seconds = Math.ceil(duration/1000);
      db.prepare("INSERT INTO c1_usage(charge,units,estimatedNano) VALUES(?,?,?)")
        .run(charge.slice(2),JSON.stringify({seconds}),seconds*220000);
      check();
      signal.throwIfAborted();
      finishJob(db,job,result.reply,undefined,result.extras);
      return;
    }
    if (order) {
      charge = typeof order === "string" ? order : order.assetId;
      await supplyAsset(db,folder,runtime,job.session,input,order,signal,
        /** 生成进度与剪辑进度分别展示，不向前端传递供应商编号。 */ message => reportJob(db,job,message));
      check();
      signal.throwIfAborted();
      if (input.approved?.spec.previewOnly) {
        finishJob(db,job,input.approved.kind === "music" ? "原创配乐已保存，可试听后选择使用。" :
          "候选已保存，可预览或引用修改。");
        return;
      }
    }
    await bindProgress(db,folder,job,input,current);
    currentInput = input;
    console.info("[C1] 开始创作", job.id, input.assets.length);
    await runEngine(runtime, input, signal, /** 仅传递预设的原生节点说明。 */ message => {
      stage = message;
      reportJob(db, job, message);
      console.info("[C1] 创作进度", job.id, message);
    });
    const { reply, info, proposal, extras } = await inspectOutput(input);
    await rm(join(outputDir, "request.json"), { force: true });
    check();
    signal.throwIfAborted();
    if (proposal) {
      // 先清除询价沙箱再公开报价，防止重启后确认的同一任务遇到残留目录。
      await rm(outputDir, { recursive: true, force: true });
      if (proposal.kind === "music") {
        if (!input.capabilities?.includes("music")) throw new Error("当前不可生成配乐");
        const disk = await statfs(folder);
        if (disk.bavail * disk.bsize < 256 * 1024 ** 2) throw new Error("配乐存储空间不足");
      }
      quoteJob(db, job, proposal, Number(budget), input.musicPreview ? "music" : undefined);
      return;
    }
    const previousMix = turnInput(job).soundPreview && latestMix(db,job.session);
    // 新候选会加入后续素材清单，旧分析已不再覆盖全部输入。此时只保留候选。
    const savedProgress = extras?.failure && !extras.candidates?.length && await preserveProgress(input);
    if (!savedProgress) await rm(join(outputDir,"checkpoint.json"),{force:true});
    check();
    signal.throwIfAborted();
    retained = finishJob(db, job, savedProgress ? reply + " 发送“继续”可沿用已保存的进度。" : reply, info, extras)
      && (!!info || !!extras?.candidates?.length || !!savedProgress);
    // 单实例顺序出片。新预览成功提交后再回收旧试听，失败时仍能对照上一份。
    if (retained && info && previousMix && /^[0-9a-f-]{36}$/.test(previousMix.id)) {
      await rm(join(folder,previousMix.id),{recursive:true,force:true}).catch(
        /** 回收失败不撤销已通过验片的试听。 */ () => console.warn("[C1] 旧试听未回收",previousMix.id));
    }
    if (extras?.failure) console.warn("[C1] 未交付新稿",job.id,extras.failure.stage,extras.failure.reason);
    else console.info("[C1] 任务结束", job.id, info ? "成片" : "无新版本");
  } catch (error) {
    // 正常重启保留运行状态，启动时在核对落盘回执后决定是否续查。用户主动停止仍保持停止。
    if (shutdown.signal.aborted || !activeJob(db, job.id)) return;
    if (error instanceof WaitingOnProvider && charge && !signal.aborted) {
      const now = Date.now();
      db.prepare(`INSERT INTO c1_polls(turn,charge,due,deadline) VALUES(?,?,?,?)
        ON CONFLICT(turn) DO UPDATE SET due=excluded.due`).run(job.id,charge.slice(2),now+10000,now+1800000);
      db.prepare("UPDATE c1_turns SET status='queued',reply='已提交生成，正在等待云端结果…' WHERE id=? AND status='running'").run(job.id);
      return;
    }
    console.error("[C1] 本次任务未交付", job.id, error instanceof Error ? error.name : "异常");
    if (error instanceof GenerationDenied) {
      if (available.delete(error.model)) publishCapabilities();
      failJob(db,job,error.message);
      return;
    }
    if (currentInput && !controller.signal.aborted && !charge && await preserveProgress(currentInput).catch(() => false)) {
      check();
      if (!controller.signal.aborted && !shutdown.signal.aborted) {
        retained = finishJob(db,job,`${stage || "正在创作"}${timeout.aborted ? "等待超时" : "处理时中断"}。已保留本轮进度，可以继续上次的剪辑。`,
          undefined,{failure:{stage:"assistant",reason:timeout.aborted ? "limit" : "execution"}});
        return;
      }
    }
    const saved = charge && generationMessage(generationReceipt(db,job.session,charge));
    failJob(db, job, saved || (charge ? "生成未能交付，已发出的请求仍可能计费。请核对后再决定是否重新生成。"
      : timeout.aborted ? "创作等待超时，请简化要求后再试。"
      : controller.signal.aborted ? "门店状态发生变化，请重新打开工作台。"
      : "本次未能完成请求，已有作品未改变。请稍后重试。"));
  } finally {
    clearInterval(monitor);
    db.prepare(`DELETE FROM c1_polls WHERE turn=? AND NOT EXISTS
      (SELECT 1 FROM c1_turns WHERE id=? AND status IN ('running','queued'))`).run(job.id,job.id);
    if (!retained) await rm(outputDir, { recursive: true, force: true });
  }
}

heartbeat(db);
const query = refresh();
const timer = setInterval(/** 定期标记可接单。 */ () => heartbeat(db), 8000);
console.info("[C1] 创作服务已启动");
try {
  while (!shutdown.signal.aborted) {
    const job = claimJob(db);
    if (job) await execute(job);
    else await delay(1000);
  }
} finally {
  shutdown.abort();
  await query;
  clearInterval(timer);
  db.exec("DELETE FROM c1_worker");
  db.close();
  shops.close();
}
