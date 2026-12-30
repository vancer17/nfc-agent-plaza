/** FireRed 调用边界。子进程只读本次授权的资料和历史版本，只能写本次输出及临时目录。 */
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { VariantSettings } from "../../src/domain/c1/variants.ts";
import { generatedKind, publicationSchema, soundSchema, type StudioSound } from "../../src/domain/c1/studio.ts";
import { proposalSchema, type Authorization } from "../../src/server/c1/charges.ts";
import { creationFailure, generatedMedia, type GeneratedItem, type RenderInfo, type TurnExtras } from "../../src/server/c1/storage.ts";

/** 由启动入口固定的引擎目录和子进程白名单环境。 */
export interface Runtime {
  home: string;
  scripts: string;
  environment: NodeJS.ProcessEnv;
}

/** 引擎只接收指定素材、当前会话的原生快照和对话。 */
export interface Creation {
  outputDir: string;
  outputLimit?: number;
  /** 仅由工作进程绑定的同授权输入及上轮只读结果。 */
  checkpointKey?: string;
  resumeCheckpoint?: string;
  capabilities?: string[];
  musicPreview?: boolean;
  transcribeCloud?: boolean;
  prompt: string;
  readOnly?: boolean;
  preview?: {path: string; version: number; durationMs: number;
    timeline?: Pick<RenderInfo,"clips" | "subtitles" | "effects">; transcript?: RenderInfo["subtitles"]};
  publish?: boolean;
  sound?: StudioSound;
  variant?:VariantSettings;
  music?: {id:string; path:string; name:string; durationMs:number}[];
  speech?: {action:"transcribe"} | {action:"edit";lines:(RenderInfo["subtitles"][number] & {deleted?:boolean})[]};
  selectedAssetIds: string[];
  shop?: { name: string; address: string; hours: string; description: string };
  assets: { id: string; name: string; path: string; logo?: boolean; brief?: {intent: string; plan: string} }[];
  generated?: (GeneratedItem & { path: string })[];
  approved?: Authorization;
  generateOnly?: boolean;
  providerTaskId?: string;
  history: { prompt: string; reply: string; context?: Record<string,unknown> }[];
  baseDir?: string;
  baseVersion?: number;
  reference?: string;
  versionRefs?: { version: number; dir: string }[];
}

/** 细化可引用片段，拒绝引擎返回任意文件路径作为客户端结果。 */
const interval = z.object({ id: z.string().min(1).max(180), startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() });
export const generatedFile = z.object({
  id: z.string().regex(/^g-[0-9a-f-]{36}$/), kind: generatedKind, name: z.string().min(1).max(240),
  width: z.number().int().positive().optional(), height: z.number().int().positive().optional(),
  durationMs: z.number().int().positive().optional(),
}).strict();
const computedId = z.string().regex(/^c-[0-9a-f-]{36}$/);
const outputs = z.array(generatedFile.extend({
  id:computedId, kind:z.enum(["decoration","illustration","effect","transition"]),
  width:z.number().int().min(1).max(2048).optional(), height:z.number().int().min(1).max(2048).optional(),
  durationMs:z.number().int().min(20).max(15000).optional(),
})).min(1).max(4);
const track = z.object({
  voiceCount:z.number().int().nonnegative().optional(), effectCount:z.number().int().nonnegative().optional(),
  computedIds:z.array(computedId).optional(), generatedIds:z.array(generatedFile.shape.id).optional(),
  hasForeground: z.boolean().optional(), sound: soundSchema.optional(),
  logoId: z.string().regex(/^photo_[a-f0-9-]{36}$/).optional(),
  generated: z.never().optional(),
  reply: z.string().max(16000),
  // 只在模型参与的成片上保留说明。说明缺失或格式不对不能影响已验收的作品。
  creativeNote: z.string().trim().min(1).max(16000).optional().catch(undefined),
  width: z.number().int().positive(), height: z.number().int().positive(),
  durationMs: z.number().int().positive(),
  effects: z.array(z.object({
    kind: z.string().min(1).max(40), targetId: z.string().min(1).max(180), durationMs: z.number().int().nonnegative(),
  })).max(2500).optional(),  // 至多 1000 个动效、500 组构图和调色、500 条字幕排版。
  clips: z.array(interval.extend({
    assetId: z.string().min(1).max(180), label: z.string().max(240),
    sourceStartMs: z.number().int().nonnegative(), sourceEndMs: z.number().int().nonnegative(),
  })).max(500),
  subtitles: z.array(interval.extend({ text: z.string().max(2000) })).max(500),
});
const estimate = z.object({ reply: z.string().max(16000), proposal: proposalSchema }).strict();
const question = z.object({ reply: z.string().min(1).max(16000) }).strict();

/** 纯本地任务不使用创作模型，隔离执行和验收说明共用同一判断。 */
function localEdit(request: Creation): boolean {
  return !!(request.speech || request.sound || (request.variant && !request.variant.creative));
}

/** 子进程使用私有进程、临时目录和只读的运行环境，不能发现其他顾客的素材或配置。 */
async function isolate(runtime: Runtime, request?: Creation): Promise<string[]> {
  const python = join(runtime.home, ".venv/bin/python");
  const dirs = new Set(["/usr", "/etc/alternatives", "/etc/ld.so.cache", "/etc/hosts", "/etc/resolv.conf", "/etc/nsswitch.conf", "/etc/ssl/certs",
    "/etc/fonts", "/etc/localtime", "/var/cache/fontconfig", join(runtime.home, "upstream"), join(runtime.home, ".venv"), runtime.scripts]);
  const link = await readlink(python).catch(/** 解释器也可以直接安装在虚拟环境中。 */ () => "");
  if (link && !resolve(dirname(python), link).startsWith("/usr/"))
    dirs.add(dirname(dirname(resolve(dirname(python), link))));
  if (request?.speech?.action === "transcribe" && !request.transcribeCloud) dirs.add(join(runtime.home, "c1-asr"));
  for (const track of request?.music ?? []) dirs.add(track.path);
  if (request?.preview) dirs.add(request.preview.path);
  if (request?.resumeCheckpoint) dirs.add(request.resumeCheckpoint);
  if (request?.baseDir) dirs.add(join(request.baseDir, "snapshot.json"));
  for (const ref of request?.versionRefs ?? []) dirs.add(join(ref.dir, "snapshot.json"));
  for (const asset of request?.assets ?? []) dirs.add(asset.path);
  for (const item of request?.generated ?? []) dirs.add(item.path);
  const args = ["--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts",
    "--proc", "/proc", "--dev", "/dev", "--size", "1073741824", "--tmpfs", "/tmp",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64"];
  for (const path of dirs) args.push("--ro-bind", path, path);
  if (request && localEdit(request)) args.push("--unshare-net");
  if (request) args.push("--bind", request.outputDir, request.outputDir);
  args.push("--chdir", "/tmp", "--", python,
    join(runtime.scripts, "run.py"), request ? join(request.outputDir, "request.json") : "--check");
  return args;
}

/** 不带用户资料启动同一个沙箱，确认 Python、工具、字体和镜头检测已就绪。 */
export async function checkEngine(runtime: Runtime): Promise<void> {
  await promisify(execFile)("bwrap", await isolate(runtime), {
    timeout: 60000, maxBuffer: 65536, env: { ...runtime.environment, C1_MODEL_API_KEY: "" },
  });
}

/** 仅显示上游已经进入的步骤，空闲等待期间不虚构进度百分比。 */
const progress = new Map<string, string>([
  ["local_asr", "正在本机识别口播…"],
  ["compute_python", "正在查看素材与计算…"],
  ["load_media", "正在读取已选素材…"],
  ["split_shots", "正在识别镜头…"],
  ["understand_clips", "正在查看画面…"],
  ["filter_clips", "正在挑选片段…"],
  ["group_clips", "正在整理镜头…"],
  ["generate_script", "正在编排短片内容…"],
  ["plan_timeline_pro", "正在安排镜头和字幕…"],
  ["revise_timeline", "正在修改时间线…"],
  ["propose_media", "正在核算生成费用…"],
  ["generate_approved", "正在生成已授权的素材…"],
  ["provider_task", "正在等待云端生成结果…"],
  ["render_video", "正在渲染成片…"],
  ["resume_edit", "已恢复上轮分析，正在继续剪辑…"],
  ["repair_edit", "正在按工具反馈修正剪辑…"],
]);

/** 进程间只允许传递节点、异常类别、声明过的参数路径和校验规则，禁止转发异常文本。 */
const diagnosticSchema = z.object({
  stage:z.string().refine(/** 复用受控进度表中的工具名。 */ name => name === "assistant" || progress.has(name)),
  errorType:z.enum(["ValidationError","InvalidEdit","MissingTimeline","ToolInvocationError","ToolError","InvalidReceipt",
    "GraphRecursionError","TimeoutError","ReadTimeout","ConnectError","ConnectionError","APIConnectionError","APITimeoutError",
    "BadRequestError","AuthenticationError","RateLimitError","InternalServerError","APIStatusError","PermissionDeniedError",
    "ValueError","TypeError","SyntaxError","KeyError","RuntimeError","ExceptionGroup","FileNotFoundError","CalledProcessError",
    "OSError","MemoryError","AttributeError","ToolException","AbortError","JSONDecodeError","EngineError"]).catch("EngineError"),
  attempt:z.number().int().min(1).max(100),
  field:z.string().max(100).regex(/^[a-zA-Z0-9_.]*$/).optional(),
  reason:z.string().max(64).regex(/^[a-z0-9_]*$/).optional(),
}).strict();

/** 畸形或过长的诊断直接丢弃，不影响正常进度、计费回执与交付。 */
export function engineDiagnostic(line:string) {
  if (!line.startsWith("c1_error:") || line.length > 512) return;
  try { return diagnosticSchema.safeParse(JSON.parse(line.slice(9))).data; }
  catch { return; }
}

/** 停止、超时或退出时结束整组渲染子进程。禁止把模型请求、素材或上游日志透传给浏览器。 */
export async function runEngine(runtime: Runtime, request: Creation, signal: AbortSignal,
  report: (message: string) => void, onProviderTask?: () => void): Promise<void> {
  await writeFile(join(request.outputDir, "request.json"), JSON.stringify(request), { mode: 0o600 });
  const args = await isolate(runtime, request);
  signal.throwIfAborted();
  await new Promise<void>(/** 等待沙箱进程完全退出，之后才能删除工作目录。 */ (accept, reject) => {
    const env = {...runtime.environment};
    if (localEdit(request)) env.C1_MODEL_API_KEY = "";
    if (request.generateOnly && request.approved?.spec.source &&
      (request.approved.kind === "effect" || request.approved.spec.model === "wan2.7-videoedit")) {
      for (const k of ["C1_AUDIO_OSS_ID", "C1_AUDIO_OSS_SECRET", "C1_AUDIO_OSS_BUCKET"]) env[k] = process.env[k];
    }
    const child = spawn("bwrap", args, { env, stdio: ["ignore", "pipe", "ignore"], detached: true });
    let pending = "", last = "assistant";
    const task = request.outputDir.split("/").at(-1);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", /** 原生节点标识可能在两次读之间被切开，不接收其他动态文本。 */ (chunk: string) => {
      const lines = (pending + chunk).split("\n");
      pending = (lines.pop() ?? "").slice(0, 513);
      for (const line of lines) {
        const node = line.trim();
        // 先保存任务号，再更新可见进度，用户此时停止也能直接查询原任务。
        if (request.generateOnly && (node === "provider_task" || node === "provider_failure")) onProviderTask?.();
        const event = engineDiagnostic(node);
        if (event) console.warn("[C1] 执行异常",task,event);
        const label = progress.get(node);
        if (label) { last = node; report(label); }
      }
    });
    /** 进程组已结束时无需再次发送信号。 */
    function cancel(): void {
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* 进程已退出 */ }
    }
    signal.addEventListener("abort", cancel, { once: true });
    child.once("error", reject);
    child.once("close", /** 按退出状态区分正常结束和失败。 */ (code,exitSignal) => {
      signal.removeEventListener("abort", cancel);
      if (!signal.aborted && code !== 0) console.warn("[C1] 沙箱异常退出",task,{last,code,exitSignal});
      if (signal.aborted || code !== 0) reject(new Error("创作进程退出 " + code));
      else accept();
    });
  });
}

/** 逐块读取，不把整条 MP4 加载进内存。 */
async function fingerprint(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const block of createReadStream(file)) hash.update(block);
  return hash.digest("hex");
}

/** 读取成片前拒绝链接和过大的结果。 */
export async function regular(path: string, max: number): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile() || !info.size || info.size > max) throw new Error("成片文件不符合要求");
}

/** 稳定标识和文件名均由可信端生成。按确定的容器探测，不让沙箱自行指定输入或路径。 */
async function inspectComputed(request:Creation, items:z.infer<typeof outputs>):Promise<void> {
  if (request.readOnly || request.publish || request.sound || request.speech || request.generateOnly ||
      items.length > (request.outputLimit ?? 0)) throw new Error("本轮不接受计算产物");
  const folder = join(request.outputDir,"generated");
  if (!(await lstat(folder)).isDirectory()) throw new Error("非法计算目录");
  const seen = new Set(request.generated?.map(/** 拒绝覆盖已有编号。 */ item => item.id));
  for (const item of items) {
    if (seen.has(item.id)) throw new Error("重复的计算素材");
    seen.add(item.id);
    const audio = item.kind === "effect", video = item.kind === "transition";
    const format = audio ? "wav" : video ? "mov" : "png_pipe";
    const file = join(folder,item.id + generatedMedia(item.kind).suffix);
    await regular(file,24 * 1024 * 1024);
    const probe = await promisify(execFile)("ffprobe",["-v","error","-protocol_whitelist","file","-f",format,
      "-show_entries","stream=codec_name,width,height:format=duration","-of","json",file],{timeout:5000,maxBuffer:8192});
    const {streams:[stream],format:meta} = z.object({
      streams:z.tuple([z.object({codec_name:z.string(),width:z.number().optional(),height:z.number().optional()})]),
      format:z.object({duration:z.coerce.number().optional()}),
    }).parse(JSON.parse(probe.stdout));
    if (stream.codec_name !== (audio ? "pcm_s16le" : video ? "h264" : "png") ||
      stream.width !== item.width || stream.height !== item.height ||
      (audio || video ? !meta.duration || !item.durationMs || Math.abs(item.durationMs-meta.duration*1000)>2 ||
        (video && item.durationMs>5000) : item.durationMs !== undefined))
      throw new Error("计算素材与交付不一致");
  }
}

/** 基于实际失败阶段说明下一步，候选交付与视频成片分别反馈。 */
function failureReply(failure:z.infer<typeof creationFailure>, partial:boolean): string {
  const stage = {plan_timeline_pro:"安排镜头和字幕",revise_timeline:"修改时间线",
    render_video:"导出视频",assistant:"整理创作结果"}[failure.stage];
  const reason = {parameters:"工具参数未通过检查",sequence:"还没有可导出的有效时间线",
    execution:"工具执行未成功",incomplete:"未得到可交付的结果",limit:"已达到本轮执行上限",
    unchanged:"导出的视频与原版相同"}[failure.reason];
  return `这次在${stage}时，${reason}，没有生成新版本。` +
    (partial ? "已保留本轮候选素材。" : "") + "可以继续当前要求，或调整后再试。";
}

/** 只接收有效的视频、真实时长与可引用的时间段。原样导出不算修改成功。 */
export async function inspectOutput(request: Creation): Promise<{ reply: string; info?: RenderInfo; extras?: TurnExtras; proposal?: z.infer<typeof proposalSchema> }> {
  const path = join(request.outputDir, "result.json"), video = join(request.outputDir, "video.mp4");
  await regular(path, 2 * 1024 * 1024);
  const raw: unknown = JSON.parse(await readFile(path, "utf8"));
  if (request.speech?.action === "transcribe" && request.preview) {
    const {reply, transcript} = question.extend({transcript:track.shape.subtitles}).parse(raw);
    let end = 0;
    for (const [index,line] of transcript.entries()) {
      if (!line.text.trim() || line.text.length > 500 || line.id !== "speech-"+(index+1) || line.startMs < end ||
        line.startMs >= line.endMs || line.endMs > request.preview.durationMs) throw new Error("口播时间不合法");
      end = line.endMs;
    }
    return {reply,extras:{transcript}};
  }
  if (request.publish && request.preview) {
    const {reply} = question.parse(raw);
    const text = reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1);
    let suggestion: unknown;
    try { suggestion = JSON.parse(text); } catch { return {reply}; }
    const result = publicationSchema.safeParse(suggestion);
    if (!result.success) return {reply:"未能整理出完整的发布草稿，可调整要求后重试。"};
    const draft = result.data, end = request.preview.durationMs;
    draft.candidates = [...new Set(draft.candidates.filter(/** 排除不属于这一版的时间点。 */ ms => ms < end))];
    if (draft.coverMs >= end) draft.coverMs = draft.candidates[0] ?? 0;
    return {reply:"已为第 " + request.preview.version + " 版准备好发布建议。",extras:{publication:draft}};
  }
  if (request.readOnly) return question.parse(raw);
  const {candidates,...payload} = z.object({candidates:outputs.optional()}).passthrough().parse(raw);
  const extras = candidates && {candidates};
  if (candidates) await inspectComputed(request,candidates);
  if ("failure" in payload) {
    const {failure} = z.object({failure:creationFailure}).strict().parse(payload);
    return {reply:failureReply(failure,!!candidates),extras:{...extras,failure}};
  }
  if (!request.approved) {
    const quote = estimate.safeParse(raw);
    if (quote.success) return quote.data;
    const text = question.safeParse(payload);
    if (text.success) return {...text.data,extras};
  }
  const { voiceCount, effectCount, computedIds = [], generatedIds, creativeNote, ...data } = track.omit({reply:true}).parse(payload);
  const aspect = request.variant?.aspect;
  if (aspect) {
    const [width,height] = aspect.split(":").map(Number);
    if (Math.abs(data.width * height - data.height * width) > 2 * Math.max(width,height))
      throw new Error("成片比例与该候选要求不符");
  }
  if (request.variant?.logoId && request.variant.logoId !== data.logoId) throw new Error("未加入选定的门店标志");
  if (data.sound?.musicId && !request.music?.some(/** 仅接受本次提供的授权音轨。 */ item => item.id === data.sound?.musicId)) throw new Error("配乐未获授权");
  if (data.logoId && !request.assets.some(/** 标志只能来自本轮授权原件。 */ a => a.logo && a.id === data.logoId))
    throw new Error("门店标志不在授权范围");
  if (request.approved?.kind === "music") {
    if (data.sound?.musicId !== request.approved.assetId || !data.sound.volume) throw new Error("本轮生成配乐未入轨");
  } else if (request.approved && !request.generated?.some(/** 摘要只能来自已归档且挂载到本轮的授权文件。 */ item =>
    item.id === request.approved?.assetId && item.kind === request.approved.kind)) throw new Error("未绑定本轮生成素材");
  // 不把服务端的绝对路径交给浏览器，也不复制历史文件。
  const previous = (request.generated ?? []).map(/** 历史元数据再次过白名单。 */ item => {
    const { id, kind, name, width, height, durationMs } = item;
    return { id, kind, name, width, height, durationMs };
  });
  const included = new Set([...computedIds, ...generatedIds ?? []]);
  const generated = [...previous, ...candidates ?? []].filter(
    /** 不把预览过的计算候选错误标记成已入片。 */ item => (generatedIds === undefined && item.id.startsWith("g-")) || included.has(item.id));
  if ([...included].some(/** 不能引入其他轮次中未授权的素材。 */ id => !generated.some(
    /** 与已归档的候选或完成检查的本轮产物核对。 */ item => item.id === id))) throw new Error("未授权的计算素材");
  const info = { ...data, generated, creativeNote: localEdit(request) ? undefined : creativeNote };
  await regular(video, 256 * 1024 * 1024);
  const media = await promisify(execFile)("ffprobe", ["-v", "error", "-protocol_whitelist", "file",
    "-f", "mov", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration",
    "-of", "json", video], { timeout: 15000, maxBuffer: 32768 });
  const actual = z.object({ streams: z.array(z.object({width:z.number(),height:z.number()})).min(1),
    format:z.object({duration:z.coerce.number().positive()}) }).parse(JSON.parse(media.stdout));
  if (actual.streams[0].width !== data.width || actual.streams[0].height !== data.height ||
    Math.abs(actual.format.duration * 1000 - data.durationMs) > 500) throw new Error("视频与时间线不匹配");
  for (const parts of [data.clips, data.subtitles]) {
    const ids = new Set<string>();
    for (const part of parts) {
      if (ids.has(part.id) || part.startMs >= part.endMs || part.endMs > data.durationMs + 100)
        throw new Error("时间线片段无效");
      ids.add(part.id);
    }
  }
  for (const clip of data.clips) {
    if (clip.assetId.startsWith("c-") && generated.some(/** 只允许有画面的交付成为镜头。 */ item =>
      item.id === clip.assetId && (item.kind === "illustration" || item.kind === "transition"))) continue;
    if (clip.assetId.startsWith("c-") || !request.assets.some(/** 引用必须来自本次提交的授权输入。 */ asset => asset.id === clip.assetId))
      throw new Error("未知素材");
  }
  if (request.baseDir && await fingerprint(video) === await fingerprint(join(request.baseDir, "video.mp4"))) {
    if (request.approved) throw new Error("已生成素材未进入成片");
    const failure = {stage:"render_video",reason:"unchanged"} as const;
    return {extras:{...extras,failure},reply:failureReply(failure,!!candidates)};
  }
  const snapshot = join(request.outputDir, "snapshot.json");
  const editable = await regular(snapshot, 16 * 1024 * 1024)
    .then(/** 已有快照，可以继续创作。 */ () => true, /** 缺快照的历史成片仍允许导出。 */ () => false);
  // 交付说明依据本次渲染的真实轨道，模型对曲目或工具结果的猜测不进入交付回执。
  const music = data.sound?.volume && data.sound.musicId
    ? request.music?.find(/** 只显示已验证的曲目名称。 */ item => item.id === data.sound?.musicId) : undefined;
  const summary = [data.clips.length + " 个镜头", data.subtitles.length + " 条字幕",
    music ? "配乐《" + music.name + "》 " + data.sound?.volume + "%" : "无独立配乐"];
  if (voiceCount) summary.push(voiceCount + " 段配音");
  if (effectCount) summary.push(effectCount + " 段音效");
  return { extras, reply: summary.join(" · "), info: { ...info, editable } };
}
