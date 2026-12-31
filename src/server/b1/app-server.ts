/**
 * B1 执行进程的单轮隔离边界。Linux 沙箱只有程序、运行库和本轮模型套接字。
 * 服务凭证保留在外层，外层校验实际出站内容并在回合结束、失败或取消时回收全部资源。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, lstat, mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import { executionLimits, type RunReport } from "../../domain/b1/execution.ts";
import { baseInstructions, ProviderError, runTurn, type AppServerTurn } from "./app-server-protocol.ts";

export { ProviderError };

/** 已撤销的业务追问和原生用户输入均不得提供给模型，原生进程会直接拒绝误调用。 */
export function isUserInputTool(name: string): boolean {
  return name === "ask_clarification" || name === "request_user_input";
}

/** 由执行进程装配的原生程序、模型目标和当轮授权上下文。 */
export type AppServerOptions = AppServerTurn & ({ binary: string } | { sandboxDir: string }) & {
  baseUrl: string;
  apiKey: string;
  /** 对通过校验的每个实际出站包复核当轮授权并登记发送尝试。 */
  beforeSend(packet: Omit<Extract<RunReport, { kind: "sending" }>, "kind" | "images">): Promise<void>;
  /** 上游接受该包并返回事件流后登记送达，然后才向原生进程开放结果。 */
  received(sequence: number): Promise<void>;
  /** 完整终帧在交给原生线程前单独结算。只有上游明确提供用量时才填入数字。 */
  settled(packet: Omit<Extract<RunReport, { kind: "settled" }>, "kind">): Promise<void>;
};

/** 图像被原生进程省略、替换或无法按授权清单发送。由执行进程映射为可恢复的图像错误。 */
export class ImageInputError extends Error {
  /** 固定错误不含文件、数据网址或原始请求内容。 */
  constructor() {
    super("模型请求中的图片与本轮授权不符或超过图片大小上限");
    this.name = "ImageInputError";
  }
}

const text = z.strictObject({ type: z.literal("input_text"), text: z.string() });
const image = z.strictObject({ type: z.literal("input_image"), image_url: z.string(), detail: z.literal("high") });
const message = z.strictObject({ type: z.literal("message"), id: z.string().optional(),
  role: z.literal("developer"), content: z.tuple([text]) });
const question = message.extend({ role: z.literal("user"), content: z.tuple([text], image) });
// Codex 0.180.0 会保留助手正文里的空标注和概率列表。先严格核对，再只转发正文并按实际内容计量。
const outputText = z.object({ type: z.literal("output_text"), text: z.string() });
const assistantText = z.strictObject({
  ...outputText.shape, annotations: z.tuple([]).optional(), logprobs: z.tuple([]).optional(),
}).pipe(outputText);
const continuation = z.discriminatedUnion("type", [
  message.extend({
    role: z.literal("assistant"), status: z.literal("completed").optional(),
    phase: z.enum(["commentary", "final_answer"]).nullish(),
    content: z.array(assistantText),
  }),
  z.strictObject({
    type: z.literal("function_call"), id: z.string().optional(), call_id: z.string().min(1),
    name: z.string(), arguments: z.string(), status: z.literal("completed").optional(),
  }),
  z.strictObject({
    type: z.literal("function_call_output"), id: z.string().optional(), call_id: z.string().min(1),
    output: z.union([z.string(), z.array(z.union([text, image]))]),
  }),
  z.strictObject({
    type: z.literal("reasoning"), id: z.string().optional(), encrypted_content: z.string().nullish(),
    summary: z.array(z.strictObject({ type: z.literal("summary_text"), text: z.string() })),
    content: z.array(z.strictObject({ type: z.literal("reasoning_text"), text: z.string() })).nullish(),
  }),
]);
const requestSchema = z.object({
  model: z.string(), stream: z.literal(true), store: z.literal(false),
  input: z.tuple([message, message, question], continuation),
  tools: z.array(z.strictObject({ type: z.literal("function"), name: z.string(), description: z.string(),
    strict: z.literal(false), parameters: z.record(z.string(), z.unknown()) })),
  tool_choice: z.literal("auto"), parallel_tool_calls: z.boolean(),
  reasoning: z.strictObject({ summary: z.literal("auto") }).optional(), include: z.array(z.literal("reasoning.encrypted_content")).optional(),
});

// 原生压缩可替换整段对话和工具记录。验证协议和能力边界，不在代理中重建或截取历史。
const nativeMessage = z.strictObject({
  type: z.literal("message"), role: z.enum(["developer", "user"]), id: z.string().optional(), content: z.array(z.union([text, image])),
});
const nativeRequest = requestSchema.extend({
  input: z.array(z.union([nativeMessage, continuation])).nonempty(),
  tools: z.array(z.object({ type: z.string(), name: z.string().optional() })),
});

/** 仅开放本地计算、读取执行结果及查看本地画面。实际参数契约从固定版本的原生目录取得。 */
const runtimeTools = new Set(["exec_command", "write_stdin", "view_image"]);

type PriorImages = NonNullable<Extract<RunReport, { kind: "sending" }>["priorImages"]>;
type Views = NonNullable<Extract<RunReport, { kind: "sending" }>["views"]>;

/** 只允许受信沙箱工具的图像回执，按真实编码字节数登记。授权和原件版本由 Web 在出站前再次验证。 */
function toolViews(input: z.infer<typeof nativeRequest>["input"], options: AppServerTurn): { views?: Views; bytes: number } {
  const calls = new Set<string>(), views: Views = [];
  let bytes = 0;
  for (const item of input) {
    if (item.type === "function_call" && options.workspace &&
        (item.name === "view_image" || (options.native?.resume && item.name === "analyze_files"))) calls.add(item.call_id);
    if (item.type !== "function_call_output" || typeof item.output === "string") continue;
    let size = 0;
    for (const block of item.output) {
      if (block.type !== "input_image") continue;
      if (!calls.has(item.call_id) || !/^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(block.image_url)) {
        throw new ImageInputError();
      }
      size += Buffer.byteLength(block.image_url);
    }
    if (size) {
      views.push({ callId: item.call_id, bytes: size });
      calls.delete(item.call_id);
      bytes += size;
    }
  }
  return { views: views.length ? views : undefined, bytes };
}

/** 仅将本轮许可且已注册的业务工具暴露给模型。原生压缩没有工具，沿用空目录。 */
function nativeBody(raw: unknown, options: AppServerTurn): ReturnType<typeof providerBody> {
  const packet = nativeRequest.safeParse(raw);
  if (!packet.success || packet.data.model !== options.model) throw new ProviderError("context_changed");
  // 原生压缩可以丢弃历史图块。实际仍出现的图块逐个交给 Web 复核，最后一批必须与本轮读取完全一致。
  const pictures: string[] = [];
  let pictureBytes = 0;
  for (const entry of packet.data.input) {
    if (entry.type !== "message" || entry.role === "assistant") continue;
    for (const block of entry.content) {
      if (block.type !== "input_image") continue;
      if (entry.role !== "user" || !/^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(block.image_url)) throw new ImageInputError();
      pictures.push(block.image_url);
      pictureBytes += Buffer.byteLength(block.image_url);
    }
  }
  const current = options.images ?? [], priorImages: PriorImages = [];
  for (const [index, url] of current.entries()) {
    if (pictures[pictures.length - current.length + index] !== url) throw new ImageInputError();
  }
  for (const url of pictures.slice(0, pictures.length - current.length)) {
    if (!options.native?.resume) throw new ImageInputError();
    priorImages.push({ digest: createHash("sha256").update(url).digest("hex"), bytes: Buffer.byteLength(url) });
  }
  const registered = new Set<string>();
  for (const item of packet.data.tools) if (item.type === "function" && item.name) registered.add(item.name);
  const tools = [];
  if (packet.data.tools.length) {
    if (options.workspace) {
      const schema = requestSchema.shape.tools.element;
      for (const item of z.object({ tools: z.array(z.unknown()) }).parse(raw).tools) {
        const tool = schema.safeParse(item).data;
        if (tool && runtimeTools.has(tool.name)) tools.push(tool);
      }
      if (tools.length !== runtimeTools.size) throw new ProviderError("context_changed");
    }
    for (const tool of options.tools) {
      if (!registered.has(tool.name)) throw new ProviderError("context_changed");
      tools.push({ type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false });
    }
  }
  const body = JSON.stringify({ ...packet.data, tools, max_output_tokens: executionLimits.maxOutputTokens });
  const bodyBytes = Buffer.byteLength(body);
  const { views, bytes } = toolViews(packet.data.input, options);
  if (bytes + pictureBytes > executionLimits.imageBytes || bodyBytes - bytes - pictureBytes > executionLimits.requestBytes) throw new ProviderError("payload_too_large");
  return { body, bodyBytes, imageBytes: bytes + pictureBytes, priorImages: priorImages.length ? priorImages : undefined, views, completed: new Map<string, string>() };
}

/** 逐包核对受信的图文清单及续答工具，剔除本地元数据后按实际序列化结果计量。 */
export function providerBody(
  raw: unknown, options: AppServerTurn, previous?: ReadonlyMap<string, string>,
): { body: string; imageBytes: number; bodyBytes: number; priorImages?: PriorImages; views?: Views; completed: ReadonlyMap<string, string> } {
  if (options.native || options.workspace) return nativeBody(raw, options);
  const parsed = requestSchema.safeParse(raw);
  const expected = options.images ?? [];
  if (!parsed.success) {
    // 0.180.0 可能把无法解码的图块替换成输入文本。用协议位置归因，不按占位文字猜测。
    for (const { path } of parsed.error.issues) {
      if (expected.length && path[0] === "input" && path[1] === 2 && path[2] === "content") throw new ImageInputError();
    }
    if (previous) throw new ProviderError("context_changed");
    throw new Error("经营分析模型或请求类型与本轮不符");
  }
  if (parsed.data.model !== options.model) throw new Error("经营分析模型与本轮不符");
  const { input, tools } = parsed.data;
  const allowed = new Map<string, string>();
  for (const tool of options.tools) allowed.set(tool.name, tool.description);
  const supplied = new Set<string>();
  for (const tool of tools) {
    if (allowed.get(tool.name) !== tool.description || supplied.has(tool.name)) throw new Error("模型请求包含未授权的工具");
    supplied.add(tool.name);
  }
  if (supplied.size !== options.tools.length) throw new Error("模型请求缺少本轮工具");
  const [base, instructions, user, ...history] = input;
  const [prompt, ...images] = user.content;
  if (base.content[0].text !== baseInstructions || instructions.content[0].text !== options.instructions ||
      prompt.text !== options.prompt) throw new Error("模型请求包含非本轮上下文");
  if (images.length !== expected.length) throw new ImageInputError();
  let imageBytes = 0;
  for (const [index, block] of images.entries()) {
    if (block.image_url !== expected[index] || !/^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(block.image_url)) {
      throw new ImageInputError();
    }
    imageBytes += Buffer.byteLength(block.image_url);
  }
  const { views, bytes } = toolViews(history, options);
  imageBytes += bytes;
  const pending = new Map<string, { name: string; arguments: string }>(), completed = new Map<string, string>();
  for (const entry of history) {
    if (entry.type === "function_call") {
      if ((!allowed.has(entry.name) && !isUserInputTool(entry.name)) || pending.has(entry.call_id) || completed.has(entry.call_id)) {
        throw new Error("模型续答包含未授权的工具");
      }
      pending.set(entry.call_id, entry);
    } else if (entry.type === "function_call_output") {
      const operation = pending.get(entry.call_id);
      if (!operation) throw new Error("模型续答包含未知工具回执");
      // 0.180.0 隔离模式对未注册的交互调用只返回这条失败回执。保留配对历史供模型自行续答，拒绝任何代答内容。
      if (isUserInputTool(operation.name) && entry.output !== "unsupported call: " + operation.name) {
        throw new Error("模型续答包含未授权的交互回执");
      }
      pending.delete(entry.call_id);
      const hash = createHash("sha256").update(JSON.stringify([operation.name, operation.arguments]))
        .update(JSON.stringify(entry.output)).digest("hex");
      completed.set(entry.call_id, hash);
    }
  }
  // 可省略过程说明。压缩后必须仍能核实先前的工具、参数和回执，编号相同不能替换内容。
  if (pending.size || (previous ? previous.size >= completed.size : history.length)) throw new ProviderError("context_changed");
  if (previous) for (const [id, hash] of previous) {
    if (completed.get(id) !== hash) throw new ProviderError("context_changed");
  }
  // 输出预算由代理强制写入，与工作台的出站预留使用同一上限。
  const body = JSON.stringify({ ...parsed.data, max_output_tokens: executionLimits.maxOutputTokens });
  const bodyBytes = Buffer.byteLength(body);
  if (imageBytes > executionLimits.imageBytes) throw new ImageInputError();
  if (bodyBytes - imageBytes > executionLimits.requestBytes) throw new ProviderError("payload_too_large");
  return { body, bodyBytes, imageBytes, views, completed };
}

/** 按启动前核准的最大包长限制沙箱入站读取量，无图时沿用文本上限。 */
async function readPacket(request: IncomingMessage, budget: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    if (!Buffer.isBuffer(chunk) || (bytes += chunk.length) > budget) throw new ProviderError("payload_too_large");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("模型请求格式无效"); }
}

const frameSchema = z.object({ type: z.string(), item: z.unknown().optional(), response: z.unknown().optional() });
const responseMeta = z.object({
  id: z.string().min(1), status: z.string(), usage: z.unknown().optional(),
  incomplete_details: z.object({ reason: z.string() }).nullish(),
});
const tokenPair = z.object({ input_tokens: z.int().nonnegative(), output_tokens: z.int().nonnegative() });

/** 只从完整 SSE 帧识别提供方协议事件。注释心跳不构成终态，不从回答正文推测用量。 */
function parseFrame(frame: string): z.infer<typeof frameSchema> | undefined {
  const data: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith("data:")) data.push(line.slice(5));
  }
  if (!data.length) return;
  try { return frameSchema.parse(JSON.parse(data.join("\n"))); }
  catch { throw new ProviderError("upstream_interrupted"); }
}

const responseItem = z.object({ type: z.string(), name: z.string().optional() });

/** 持久线程带有原生内置工具。在模型输出进入 Codex 前拒绝非本轮工具及其他行动项。 */
function checkAction(raw: unknown, allowed: ReadonlySet<string>): void {
  const item = responseItem.safeParse(raw).data;
  if (item?.type === "message" || item?.type === "reasoning") return;
  if (item?.type === "function_call" && item.name && (allowed.has(item.name) || isUserInputTool(item.name))) return;
  throw new ProviderError("context_changed");
}

/** 按原始字节限制单包响应，完整帧逐个流向本机。结算以提供方终帧为准，缺失时保留待核对的预留。 */
export async function* responseFrames(
  body: ReadableStream<Uint8Array>, sequence: number, settled: AppServerOptions["settled"], signal: AbortSignal,
  allowed?: ReadonlySet<string>,
): AsyncGenerator<string, void> {
  const reader = body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  const boundary = /\r?\n\r?\n/g;
  let pending = "", tail = "", responseBytes = 0, id: string | undefined;
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      responseBytes += value.byteLength;
      if (responseBytes > executionLimits.responseBytes) throw new ProviderError("payload_too_large");
      // 最长分隔符为两个 CRLF。仅用末三字符与新分片匹配，避免逐包复制或扫描长事件。
      const chunk = tail + decoder.decode(value, { stream: true });
      let offset = 0;
      while (boundary.test(chunk)) {
        signal.throwIfAborted();
        const frame = pending + chunk.slice(offset, boundary.lastIndex);
        pending = "";
        offset = boundary.lastIndex;
        const event = parseFrame(frame);
        if (allowed && event) {
          if (event.item !== undefined) checkAction(event.item, allowed);
          if (event.response !== undefined) {
            const output = z.object({ output: z.array(z.unknown()) }).safeParse(event.response).data;
            for (const item of output?.output ?? []) checkAction(item, allowed);
          }
        }
        if (event?.type === "response.created") {
          const start = responseMeta.safeParse(event.response);
          if (id || !start.success) throw new ProviderError("upstream_interrupted");
          id = start.data.id;
        } else if (event?.type === "response.completed" || event?.type === "response.incomplete" || event?.type === "response.failed") {
          const terminal = responseMeta.safeParse(event.response).data;
          if (!terminal || (id && terminal.id !== id) || event.type !== "response." + terminal.status) {
            throw new ProviderError("upstream_interrupted");
          }
          const usage = tokenPair.safeParse(terminal.usage);
          await settled({
            sequence, responseBytes, input: usage.data?.input_tokens, output: usage.data?.output_tokens,
          });
          signal.throwIfAborted();
          if (terminal.status !== "completed") {
            throw new ProviderError(terminal.incomplete_details?.reason === "max_output_tokens"
              ? "payload_too_large" : "upstream_interrupted");
          }
          yield frame;
          return;
        } else if (event?.type === "error") {
          throw new ProviderError("upstream_interrupted");
        }
        yield frame;
      }
      const split = Math.max(offset, chunk.length - 3);
      pending += chunk.slice(offset, split);
      tail = chunk.slice(split);
    }
    throw new ProviderError("upstream_interrupted");
  } finally {
    reader.releaseLock();
  }
}

/** 工厂的控制连接和每轮模型套接字只允许在运行用户独占的共享目录内建立。 */
export async function checkSandboxDirectory(directory: string): Promise<void> {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) ||
      Buffer.byteLength(join(directory, "b1-app-XXXXXX/provider.sock")) > 107) {
    throw new Error("沙箱通信目录须为运行用户独占的短路径目录");
  }
}

/** 在独立文件与网络命名空间启动唯一的 stdio 子进程，内部回环只连本轮 Unix 套接字。 */
export function launchAppServer(binary: string, socket: string, home?: string, workspace?: AppServerTurn["workspace"]): ChildProcessWithoutNullStreams {
  // Q1 的执行进程仅可查看本 PID 空间，须由受信启动器为 bwrap 单独准备 procfs。
  const isolated = process.env.B1_PRIVATE_PROC === "1";
  return spawn(isolated ? "/usr/bin/python3" : "/usr/bin/bwrap", [
    ...(isolated ? ["-I", "-B", "/opt/plaza/private-proc.py", "bwrap"] : []),
    "--unshare-all", "--die-with-parent", "--new-session",
    // 只有计算轮需要嵌套沙箱。proc 属于新 PID 命名空间，宿主的进程和业务目录都不挂载。
    ...(workspace ? [
      "--proc", "/proc", "--ro-bind", "/usr/bin/bwrap", "/bin/bwrap", "--ro-bind", "/bin/bash", "/bin/bash",
      "--ro-bind", "/usr/bin/python3", "/bin/python3", "--ro-bind", "/usr/share", "/usr/share",
      "--ro-bind-try", "/etc/matplotlibrc", "/etc/matplotlibrc", "--ro-bind-try", "/usr/bin/fc-list", "/bin/fc-list",
      "--ro-bind-try", "/etc/fonts", "/etc/fonts", "--ro-bind", "/etc/alternatives", "/etc/alternatives",
      "--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache",
      "--ro-bind", workspace.input, "/input", "--bind", workspace.work, "/work",
      ...["ls", "cat", "mkdir", "head", "tail", "wc", "mv", "cp", "rm", "grep", "sed", "find"].flatMap(
        /** 仅映射计算和本地文件操作所需命令。 */
        (name: string): string[] => ["--ro-bind", "/usr/bin/" + name, "/bin/" + name],
      ),
    ] : ["--symlink", "/bin/codex", "/proc/self/exe", "--dir", "/work"]),
    "--dev", "/dev", ...(workspace ? ["--size", "33554432"] : []), "--tmpfs", "/tmp",
    "--ro-bind", "/usr/lib", "/usr/lib", "--symlink", "usr/lib", "/lib",
    "--ro-bind-try", "/usr/lib64", "/usr/lib64", "--symlink", "usr/lib64", "/lib64",
    "--ro-bind", "/bin/sh", "/bin/sh", "--ro-bind", "/usr/bin/systemd-socket-activate", "/bin/listen",
    "--ro-bind", binary, "/bin/codex", "--ro-bind", socket, "/provider.sock",
    ...(home ? ["--bind", home] : ["--dir"]), "/home/runner/.codex", "--chdir", "/work",
    "--", "/bin/sh", "-ec",
    '/bin/listen -l 127.0.0.1:8080 /usr/lib/systemd/systemd-socket-proxyd /provider.sock </dev/null >&2 & exec /bin/codex app-server --listen stdio:// "$@"',
    "b1", "-c", 'model_provider="plaza"',
    "-c", 'model_providers.plaza={name="plaza",base_url="http://127.0.0.1:8080/v1",wire_api="responses",request_max_retries=0,stream_max_retries=0}',
    "-c", 'approval_policy="never"', ...(workspace ? [
      // workspace-write 的默认读取范围包含原生线程存储。显式收窄为运行库、只读原件和当前尝试的工作目录。
      "-c", 'default_permissions="b1"', "-c", 'permissions.b1.network.enabled=false',
      "-c", 'permissions.b1.filesystem={":minimal"="read","/bin"="read","/lib"="read","/lib64"="read","/usr/lib"="read","/usr/lib64"="read","/usr/share"="read","/etc/fonts"="read","/etc/matplotlibrc"="read","/etc/alternatives"="read","/etc/ld.so.cache"="read","/input"="read","/work"="write"}',
      "-c", 'shell_environment_policy.set={HOME="/work",TMPDIR="/work",MPLCONFIGDIR="/work/.mpl",OPENBLAS_NUM_THREADS="1",OMP_NUM_THREADS="1",LANG="C.UTF-8",TZ="Asia/Shanghai"}',
    ] : ["-c", 'sandbox_mode="read-only"']),
    ...(home ? ["-c", "model_auto_compact_token_limit=45000", "-c", "features.memories=false", "-c", "features.multi_agent=false"] : []),
    "-c", 'web_search="disabled"', "-c", "analytics.enabled=false", "-c", "check_for_update_on_startup=false",
  ], {
    env: { NODE_ENV: "production", PATH: "/bin", HOME: "/home/runner", CODEX_HOME: "/home/runner/.codex", LANG: "C.UTF-8" },
    timeout: executionLimits.lifetimeMs, killSignal: "SIGKILL",
  });
}

/** 只复制上次已提交的完整原生状态。独占新目录，崩溃或失租的写入永远不能污染已提交副本。 */
async function threadHome(target: NonNullable<AppServerTurn["native"]>, scratch: string): Promise<string> {
  const home = join(target.temporary ? scratch : target.root, z.uuid().parse(target.key));
  try {
    await mkdir(target.root, { recursive: true, mode: 0o700 });
    await mkdir(home, { mode: 0o700 });
    if (target.resume) {
      const source = join(target.root, z.uuid().parse(target.resume.key));
      await cp(source, home, { recursive: true, verbatimSymlinks: true });
    }
    return home;
  } catch { throw new ProviderError("context_changed"); }
}

/** 运行一次隔离的经营诊断。启动回执落库前阻止模型访问，只有终态确认且清理完成才交付纯文本。 */
export async function runAppServer(options: AppServerOptions): Promise<string> {
  options.signal.throwIfAborted();
  // 在原生进程接触图块之前拒绝超量输入，整包实际计量仍在代理完成。
  let budget = executionLimits.requestBytes;
  for (const url of options.images ?? []) budget += Buffer.byteLength(url);
  if (budget > executionLimits.requestBytes + executionLimits.imageBytes) throw new ImageInputError();
  // 由调用方配置固定目标。专用沙箱只处理原生协议，不接收模型密钥和可执行文件路径。
  if (options.workspace) budget = executionLimits.requestBytes + executionLimits.imageBytes;
  const target = options.baseUrl + "/responses";
  const endpoint = "sandboxDir" in options ? options : { binary: await realpath(options.binary) };
  if ("sandboxDir" in endpoint) await checkSandboxDirectory(endpoint.sandboxDir);
  else if (!(await stat(endpoint.binary)).isFile()) throw new Error("经营分析程序必须是普通文件");
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal, AbortSignal.timeout(executionLimits.lifetimeMs)]);
  const ready = Promise.withResolvers<void>();
  const transfers = new Set<Promise<void>>();
  const allowed = options.native || options.workspace ? new Set<string>(options.workspace ? runtimeTools : []) : undefined;
  for (const tool of options.tools) allowed?.add(tool.name);
  let sequence = 0;
  let previous: ReadonlyMap<string, string> | undefined;

  /** 只转发到执行进程指定的 Responses 地址，禁止沿用沙箱请求头、跨站重定向或后台重试。 */
  async function forward(request: IncomingMessage, response: ServerResponse, sequence: number): Promise<void> {
    const raw = await readPacket(request, budget);
    const { body, bodyBytes, imageBytes, priorImages, views, completed } = providerBody(raw, options, previous);
    await ready.promise;
    signal.throwIfAborted();
    if (response.destroyed) return;
    const disconnected = new AbortController();
    response.once("close",
      /** 沙箱主动断开时立即取消尚未结束的上游调用。 */
      (): void => disconnected.abort(),
    );
    await options.beforeSend({ sequence, bodyBytes, imageBytes, priorImages, views });
    // 持久线程可能一次生成完整计算程序，仍在 120 秒进度保护前收回。临时调用沿用原有时限。
    const timeout = AbortSignal.timeout(options.native ? 105000 : executionLimits.upstreamMs);
    const upstreamSignal = AbortSignal.any([disconnected.signal, signal, timeout]);
    upstreamSignal.throwIfAborted();
    previous = completed;
    try {
      const upstream = await fetch(target, {
        method: "POST", body, redirect: "error", signal: upstreamSignal,
        headers: { Authorization: "Bearer " + options.apiKey, "Content-Type": "application/json" },
      }).catch(
        /** 网络异常可能带有上游地址和凭据，仅区分超时与未确认。 */
        (): never => { throw new ProviderError(timeout.aborted ? "upstream_timeout" : "upstream_interrupted"); },
      );
      if (upstream.status === 413) throw new ProviderError("payload_too_large");
      if (upstream.status === 408 || upstream.status === 504) throw new ProviderError("upstream_timeout");
      if (upstream.status !== 200 || !upstream.body || upstream.headers.get("content-type")?.split(";")[0].trim() !== "text/event-stream") {
        throw new ProviderError("upstream_interrupted");
      }
      upstreamSignal.throwIfAborted();
      await options.received(sequence);
      try {
        upstreamSignal.throwIfAborted();
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        for await (const frame of responseFrames(upstream.body, sequence, options.settled, upstreamSignal, allowed)) {
          if (!response.write(frame)) await once(response, "drain", { signal: upstreamSignal });
        }
        response.end();
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        throw new ProviderError(timeout.aborted ? "upstream_timeout" : "upstream_interrupted");
      }
    } finally {
      // 已收到终帧或传输异常时，关闭可能仍在等待网络数据的连接，不再读取尾随内容。
      disconnected.abort();
    }
  }

  const server = createServer({ requestTimeout: 10000 },
    /** 同一原生线程只允许一包在途，序号用于核对回执，完成后即释放传输任务。 */
    (request: IncomingMessage, response: ServerResponse): void => {
      if (signal.aborted || request.method !== "POST" || request.url !== "/v1/responses" || transfers.size) {
        stop.abort(new Error("模型请求超出本轮授权范围"));
        response.destroy();
        return;
      }
      const transfer = forward(request, response, ++sequence).catch(
        /** 上游失败只保留受控错误，不把原始网络消息写入业务事件或日志。 */
        (error: unknown): void => {
          if (!signal.aborted) stop.abort(error instanceof Error ? error : new ProviderError("upstream_interrupted"));
        },
      ).finally(
        /** 连接结束后立即释放请求、响应及相关闭包。 */
        (): void => { transfers.delete(transfer); },
      );
      transfers.add(transfer);
    },
  );
  const dir = await mkdtemp(join("sandboxDir" in endpoint ? endpoint.sandboxDir : tmpdir(), "b1-app-"));
  const socket = join(dir, "provider.sock");
  let child: ChildProcessWithoutNullStreams | undefined, exited: Promise<void> | undefined;
  let control: Socket | undefined;
  const startup = setTimeout(
    /** 初始化和登记未按时完成时不再启动上游。 */
    (): void => stop.abort(new Error("经营分析进程启动超时")), 15000,
  );
  try {
    await once(server.listen(socket), "listening", { signal });
    signal.throwIfAborted();
    /** 等待线程标识已成功登记，释放首个模型请求。 */
    function allowProvider(): void {
      clearTimeout(startup);
      ready.resolve();
    }
    /** 启动错误、管道错误和写入已关闭连接统一终止当前运行。 */
    function brokenPipe(): void {
      stop.abort(new Error("经营分析进程连接失败"));
    }
    if ("sandboxDir" in endpoint) {
      control = createConnection(join(endpoint.sandboxDir, "control.sock"));
      control.on("error", brokenPipe);
      control.once("close", brokenPipe);
      await once(control, "connect", { signal });
      signal.throwIfAborted();
      // 首部只有 mkdtemp 生成的固定长度轮次名，后续字节即原生 stdio 双向协议。
      control.write(basename(dir));
      return await runTurn({ ...options, signal }, control, control, allowProvider);
    }
    child = launchAppServer(endpoint.binary, socket, options.native && await threadHome(options.native, dir), options.workspace);
    child.on("error", brokenPipe);
    child.stdin.on("error", brokenPipe);
    child.stdout.on("error", brokenPipe);
    // 标准错误可能含有上游资料，排空独立管道，不进入应用日志和 stdout 协议。
    child.stderr.resume();
    const closed = Promise.withResolvers<void>();
    child.once("close", closed.resolve);
    exited = closed.promise;
    const answer = await runTurn({ ...options, signal }, child.stdin, child.stdout, allowProvider);
    // 回合结束后交给 App Server 正常关闭原生存储，再允许 Web 发布下一轮恢复键。
    if (options.native) {
      child.stdin.end();
      const grace = setTimeout(
        /** 关闭失败则拒绝复用未确认的写入。 */
        (): void => stop.abort(new ProviderError("context_changed")), 5000,
      );
      try {
        await Promise.race([exited, once(signal, "abort")]);
        signal.throwIfAborted();
        if (child.exitCode !== 0) throw new ProviderError("context_changed");
      } finally { clearTimeout(grace); }
    }
    return answer;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(startup);
    stop.abort();
    ready.resolve();
    control?.destroy();
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    try {
      const closing = server[Symbol.asyncDispose]();
      server.closeAllConnections();
      await Promise.all([exited, closing, ...transfers]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
