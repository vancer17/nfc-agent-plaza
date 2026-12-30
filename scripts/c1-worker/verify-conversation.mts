/**
 * 内容工作台的人工对话验收。复用正式沙箱和验片逻辑，独立于门店库、队列和生成授权。
 * 显式确认后，所选视频、创作资料及对话可能由本机代理送往模型并产生费用。
 * 每轮仅执行一次，原生模型和节点内部仍可能重试，由代理限制调用和用量。
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { checkEngine, inspectOutput, regular, runEngine, type Creation, type Runtime } from "./engine.mts";

const usage = `node scripts/c1-worker/verify-conversation.mts --mode choice|named|resume --video 样片.mp4 --out 仓库外新目录 [--brief 分镜.json] --confirm
choice 选择方向二，named 选择辣引子。resume 另需 --checkpoint 进度.json --history 历史.json。
分镜文件包含 intent、plan 两个字符串。历史文件包含 checkpointKey、assetId、history，末轮 context.status 须为 failed。
需配置 C1_STORYLINE_HOME、C1_MODEL_BASE_URL（http://127.0.0.1:端口/v1）、C1_MODEL_API_KEY（代理令牌）。
--confirm 表示已获准将本次资料交给指定模型，已在本机代理设置调用额度。禁止额外生成和报价。`;

const key = z.string().regex(/^[0-9a-f]{64}$/);
const sourceId = z.string().regex(/^[a-zA-Z0-9_-]{1,180}$/);
const historyFile = z.object({
  checkpointKey: key, assetId: sourceId,
  history: z.array(z.object({
    prompt: z.string().min(1).max(16000), reply: z.string().min(1).max(16000),
    context: z.object({
      status: z.enum(["completed", "failed"]).optional(), assetIds: z.array(sourceId).max(1).optional(),
    }).strict().optional(),
  }).strict()).min(1).max(10),
}).strict();
const checkpointFile = z.object({
  checkpointKey: key,
  nodes: z.object({load_media: z.object({media: z.tuple([z.object({assetId: sourceId})])})}),
});

/** 仅加载操作者指定的小型文本数据，原生节点的内容和依赖由正式引擎核验。 */
async function load(path: string, bytes: number): Promise<unknown> {
  await regular(path, bytes);
  return JSON.parse(await readFile(path, "utf8"));
}

/** 只向沙箱传递模型配置，禁止回退到不受验收额度约束的外部域名。 */
function runtime(): Runtime {
  const home = resolve(z.string().trim().min(1).parse(process.env.C1_STORYLINE_HOME));
  const url = new URL(process.env.C1_MODEL_BASE_URL || "");
  if (!/^http:\/\/127\.0\.0\.1:\d+\/v1\/?$/.test(url.href)) throw new Error();
  return {
    home, scripts: resolve(import.meta.dirname, "../c1-storyline"),
    environment: {
      NODE_ENV: "production", PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: "/tmp", TMPDIR: "/tmp",
      OPENBLAS_NUM_THREADS: "2", OMP_NUM_THREADS: "2", PYTHONDONTWRITEBYTECODE: "1",
      C1_STORYLINE_HOME: home, C1_MODEL_BASE_URL: url.href,
      C1_MODEL_API_KEY: z.string().trim().min(1).parse(process.env.C1_MODEL_API_KEY),
      C1_MODEL: process.env.C1_MODEL || undefined, C1_VISION_MODEL: process.env.C1_VISION_MODEL || undefined,
    },
  };
}

/** 只对外打印固定步骤、数量及耗时。原文、验收后的轨道和成片保留在本地私有目录。 */
async function turn(engine: Runtime, input: Creation, index: number): Promise<string> {
  const dir = input.outputDir;
  await mkdir(dir);
  const start = performance.now();
  const steps: {step: string; ms: number}[] = [];
  /** 使用单调时钟记录自本轮启动以来的耗时。 */
  const elapsed = (): number => Math.round(performance.now() - start);
  const stats = {turn: index, steps};
  try {
    await runEngine(engine, input, AbortSignal.timeout(600_000),
      /** 引擎已将原始事件映射为固定文案。 */ (step: string) => { steps.push({step, ms: elapsed()}); });
    const {reply, info, extras, proposal} = await inspectOutput(input);
    if (proposal) throw new Error();
    const outcome = extras?.failure ? "failed" : info ? "video" : "text";
    // 未命中进度时，即使从头重做并成片也不能算作续剪验收通过。
    const restored = input.resumeCheckpoint ? steps.some(
      /** 对照正式引擎的恢复事件。 */ item => item.step.startsWith("已恢复上轮分析")) : undefined;
    const summary = {...stats, restored, elapsedMs: elapsed(), outcome, failure: extras?.failure, replyLength: reply.length,
      durationMs: info?.durationMs, clips: info?.clips.length, subtitles: info?.subtitles.length,
      effects: info?.effects?.length, creativeNoteLength: info?.creativeNote?.length};
    await writeFile(join(dir, "report.json"), JSON.stringify({summary, reply, tracks: info}, null, 2));
    console.log(JSON.stringify(summary));
    if (extras?.failure && input.checkpointKey) {
      const history = [...input.history, {prompt: input.prompt, reply, context: {status: "failed"}}].slice(-10);
      await writeFile(join(dir, "history.json"), JSON.stringify({
        checkpointKey: input.checkpointKey, assetId: input.assets[0].id, history,
      }));
    }
    if (restored === false || outcome !== (index === 1 ? "text" : "video")) process.exitCode = 1;
    return reply;
  } catch {
    console.error(JSON.stringify({...stats, elapsedMs: elapsed(), outcome: "interrupted"}));
    throw new Error();
  } finally {
    await rm(join(dir, "request.json"), {force: true});
  }
}

/** 两轮均由模型决定调用哪些工具。续作核对历史与进度的标识，原件对应关系由验收者确认。 */
async function main(): Promise<void> {
  const {values} = parseArgs({options: {
    mode: {type: "string"}, video: {type: "string"}, out: {type: "string"}, brief: {type: "string"},
    checkpoint: {type: "string"}, history: {type: "string"}, confirm: {type: "boolean"}, help: {type: "boolean"},
  }});
  if (values.help) return console.log(usage);
  if (!values.confirm || !values.video || !values.out) throw new Error();
  const mode = z.enum(["choice", "named", "resume"]).parse(values.mode);
  const engine = runtime();
  const original = resolve(values.video);
  if (![".mp4", ".mov", ".webm", ".avi"].includes(extname(original).toLowerCase())) throw new Error();
  await regular(original, 256 * 1024 * 1024);
  const video = await realpath(original);
  const brief = values.brief ? z.object({intent: z.string().max(800), plan: z.string().max(4000)})
    .strict().parse(await load(values.brief, 64 * 1024)) : undefined;
  const out = join(await realpath(dirname(resolve(values.out))), basename(resolve(values.out)));
  const repo = await realpath(resolve(import.meta.dirname, "../.."));
  if (out === repo || out.startsWith(repo + sep)) throw new Error();
  let id = "usr_" + randomUUID(), checkpointKey = randomBytes(32).toString("hex");
  let resumeCheckpoint: string | undefined;
  let history: Creation["history"] = [];
  if (mode === "resume") {
    if (!values.history || !values.checkpoint) throw new Error();
    const saved = historyFile.parse(await load(values.history, 512 * 1024));
    const file = checkpointFile.parse(await load(values.checkpoint, 4 * 1024 * 1024));
    for (const item of saved.history) {
      const asset = item.context?.assetIds?.[0];
      if (asset && asset !== saved.assetId) throw new Error();
    }
    if (saved.history.at(-1)?.context?.status !== "failed" || file.checkpointKey !== saved.checkpointKey ||
        file.nodes.load_media.media[0].assetId !== saved.assetId) throw new Error();
    id = saved.assetId;
    checkpointKey = saved.checkpointKey;
    resumeCheckpoint = await realpath(values.checkpoint);
    history = saved.history;
  } else if (values.history || values.checkpoint) throw new Error();

  await mkdir(out);
  await checkEngine(engine);
  const common = {
    history, checkpointKey, capabilities: [], outputLimit: 4,
    assets: [{id, name: "授权样片", path: video, brief}],
  };
  if (mode !== "resume") {
    const prompt = "我想给门店拍一条短片，先帮我想两个方向。" +
      (mode === "named" ? "第一个方向就叫「辣引子」吧，第二个你来想。" : "");
    const reply = await turn(engine, {...common, readOnly: true, checkpointKey: undefined, prompt, outputDir: join(out, "1"), selectedAssetIds: [id]}, 1);
    if (process.exitCode) return;
    history.push({prompt, reply, context: {assetIds: [id]}});
  }
  const prompt = mode === "resume" ? "继续" : mode === "named" ? "用辣引子吧" : "我觉得可以用方向二";
  await turn(engine, {...common, prompt, outputDir: join(out, "2"), selectedAssetIds: [], resumeCheckpoint}, 2);
}

process.umask(0o077);
try {
  await main();
} catch {
  console.error("验收未完成。请检查输入、代理和运行环境。\n" + usage);
  process.exitCode = 1;
}
