/**
 * B1 执行进程的单轮隔离边界。Linux 沙箱只有程序、运行库和本轮模型套接字。
 * 服务凭证保留在外层，外层校验实际出站内容并在回合结束、失败或取消时回收全部资源。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { z } from "zod";
import { executionLimits } from "../../domain/b1/execution.ts";
import { baseInstructions, runTurn, type AppServerTurn } from "./app-server-protocol.ts";

/** 由执行进程装配的原生程序、模型目标和当轮授权上下文。 */
export interface AppServerOptions extends AppServerTurn {
  binary: string;
  baseUrl: string;
  apiKey: string;
  /** 对通过校验的每个实际出站包复核当轮授权并登记发送尝试。 */
  beforeSend?(packet: { sequence: number; bodyBytes: number; imageBytes: number }): Promise<void>;
  /** 上游接受该包并返回事件流后登记送达，然后才向原生进程开放结果。 */
  received?(sequence: number): Promise<void>;
}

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
const continuation = z.discriminatedUnion("type", [
  message.extend({
    role: z.literal("assistant"), status: z.literal("completed").optional(),
    phase: z.enum(["commentary", "final_answer"]).nullish(),
    content: z.array(z.strictObject({ type: z.literal("output_text"), text: z.string() })),
  }),
  z.strictObject({
    type: z.literal("function_call"), id: z.string().optional(), call_id: z.string().min(1),
    name: z.string(), arguments: z.string(), status: z.literal("completed").optional(),
  }),
  z.strictObject({
    type: z.literal("function_call_output"), id: z.string().optional(), call_id: z.string().min(1),
    output: z.union([z.string(), z.array(text)]),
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

/** 逐包核对受信的图文清单及续答工具，剔除本地元数据后按实际序列化结果计量。 */
export function providerBody(
  raw: unknown, options: AppServerTurn, sequence: number,
): { body: string; imageBytes: number; bodyBytes: number } {
  const parsed = requestSchema.safeParse(raw);
  const expected = options.images ?? [];
  if (!parsed.success) {
    // 0.180.0 可能把无法解码的图块替换成输入文本。用协议位置归因，不按占位文字猜测。
    for (const { path } of parsed.error.issues) {
      if (expected.length && path[0] === "input" && path[1] === 2 && path[2] === "content") throw new ImageInputError();
    }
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
  const pending = new Set<string>(), completed = new Set<string>();
  for (const entry of history) {
    if (entry.type === "function_call") {
      if (!allowed.has(entry.name) || pending.has(entry.call_id) || completed.has(entry.call_id)) {
        throw new Error("模型续答包含未授权的工具");
      }
      pending.add(entry.call_id);
    } else if (entry.type === "function_call_output") {
      if (!pending.delete(entry.call_id)) throw new Error("模型续答包含未知工具回执");
      completed.add(entry.call_id);
    }
  }
  if ((sequence === 1 && history.length) || pending.size || completed.size < sequence - 1) {
    throw new Error("模型请求包含额外或不完整的上下文");
  }
  const body = JSON.stringify(parsed.data), bodyBytes = Buffer.byteLength(body);
  if (imageBytes > executionLimits.imageBytes) throw new ImageInputError();
  if (bodyBytes - imageBytes > executionLimits.requestBytes) throw new Error("模型请求超过大小上限");
  return { body, bodyBytes, imageBytes };
}

/** 按启动前核准的最大包长限制沙箱入站读取量，无图时沿用文本上限。 */
async function readPacket(request: IncomingMessage, budget: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    if (!Buffer.isBuffer(chunk) || (bytes += chunk.length) > budget) throw new Error("模型请求超过大小上限");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("模型请求格式无效"); }
}

/** 在独立文件与网络命名空间启动唯一的 stdio 子进程，内部回环只连本轮 Unix 套接字。 */
function launch(binary: string, socket: string): ChildProcessWithoutNullStreams {
  return spawn("/usr/bin/bwrap", [
    "--unshare-all", "--die-with-parent", "--new-session",
    // 原生程序只需通过 readlink 定位自身。沙箱仅提供固定路径，不挂载 procfs 或暴露父进程信息。
    "--symlink", "/bin/codex", "/proc/self/exe", "--dev", "/dev", "--tmpfs", "/tmp",
    "--ro-bind", "/usr/lib", "/usr/lib", "--symlink", "usr/lib", "/lib",
    "--ro-bind-try", "/usr/lib64", "/usr/lib64", "--symlink", "usr/lib64", "/lib64",
    "--ro-bind", "/bin/sh", "/bin/sh", "--ro-bind", "/usr/bin/systemd-socket-activate", "/bin/listen",
    "--ro-bind", binary, "/bin/codex", "--ro-bind", socket, "/provider.sock",
    "--dir", "/home/runner/.codex", "--dir", "/work", "--chdir", "/work",
    "--", "/bin/sh", "-ec",
    '/bin/listen -l 127.0.0.1:8080 /usr/lib/systemd/systemd-socket-proxyd /provider.sock </dev/null >&2 & exec /bin/codex app-server --listen stdio:// "$@"',
    "b1", "-c", 'model_provider="plaza"',
    "-c", 'model_providers.plaza={name="plaza",base_url="http://127.0.0.1:8080/v1",wire_api="responses",request_max_retries=0,stream_max_retries=0}',
    "-c", 'approval_policy="never"', "-c", 'sandbox_mode="read-only"',
    "-c", 'web_search="disabled"', "-c", "analytics.enabled=false", "-c", "check_for_update_on_startup=false",
  ], {
    env: { NODE_ENV: "production", PATH: "/bin", HOME: "/home/runner", CODEX_HOME: "/home/runner/.codex", LANG: "C.UTF-8" },
    timeout: executionLimits.timeoutMs, killSignal: "SIGKILL",
  });
}

/** 运行一次隔离的经营诊断。启动回执落库前阻止模型访问，只有终态确认且清理完成才交付纯文本。 */
export async function runAppServer(options: AppServerOptions): Promise<string> {
  options.signal.throwIfAborted();
  if (options.images?.length && (!options.beforeSend || !options.received)) throw new Error("图片缺少逐包授权和送达登记");
  // 在原生进程接触图块之前拒绝超量输入，整包实际计量仍在代理完成。
  let budget = executionLimits.requestBytes;
  for (const url of options.images ?? []) budget += Buffer.byteLength(url);
  if (budget > executionLimits.requestBytes + executionLimits.imageBytes) throw new ImageInputError();
  // 地址与可执行路径由 getB1WorkerConfig 验证，不使用沙箱请求指定的主机和端口。
  const target = options.baseUrl + "/responses";
  const binary = await realpath(options.binary);
  if (!(await stat(binary)).isFile()) throw new Error("经营分析程序必须是普通文件");
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal, AbortSignal.timeout(executionLimits.timeoutMs)]);
  const ready = Promise.withResolvers<void>();
  const transfers: Promise<void>[] = [];

  /** 只转发到执行进程指定的 Responses 地址，禁止沿用沙箱请求头、跨站重定向或后台重试。 */
  async function forward(request: IncomingMessage, response: ServerResponse, sequence: number): Promise<void> {
    const raw = await readPacket(request, budget);
    const { body, bodyBytes, imageBytes } = providerBody(raw, options, sequence);
    await ready.promise;
    signal.throwIfAborted();
    if (response.destroyed) return;
    const disconnected = new AbortController();
    response.once("close",
      /** 沙箱主动断开时立即取消尚未结束的上游调用。 */
      (): void => disconnected.abort(),
    );
    const upstreamSignal = AbortSignal.any([disconnected.signal, signal, AbortSignal.timeout(60000)]);
    await options.beforeSend?.({ sequence, bodyBytes, imageBytes });
    upstreamSignal.throwIfAborted();
    let upstream: Response;
    try {
      upstream = await fetch(target, {
        method: "POST", body, redirect: "error", signal: upstreamSignal,
        headers: { Authorization: "Bearer " + options.apiKey, "Content-Type": "application/json" },
      });
    } catch {
      // 原生请求头校验失败时错误可能包含凭据，不向业务事件或日志转抛。
      throw new Error("经营分析模型连接失败");
    }
    if (upstream.status !== 200 || !upstream.body || upstream.headers.get("content-type")?.split(";")[0].trim() !== "text/event-stream") {
      await upstream.body?.cancel();
      throw new Error("模型未返回事件流，HTTP " + upstream.status);
    }
    upstreamSignal.throwIfAborted();
    await options.received?.(sequence);
    upstreamSignal.throwIfAborted();
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    try { await upstream.body.pipeTo(Writable.toWeb(response), { signal: upstreamSignal, preventAbort: true }); }
    catch { throw new Error("经营分析模型事件流中断"); }
  }

  const server = createServer({ requestTimeout: 10000 },
    /** 单轮最多一次初始请求及每个工具回执一次续答，违规立即中断本轮。 */
    (request: IncomingMessage, response: ServerResponse): void => {
      if (signal.aborted || request.method !== "POST" || request.url !== "/v1/responses" || transfers.length >= executionLimits.tools + 1) {
        stop.abort(new Error("模型请求超出本轮授权范围"));
        response.destroy();
        return;
      }
      transfers.push(forward(request, response, transfers.length + 1).catch(
        /** 上游失败时只保留受控错误，不将请求体、密钥或原始响应带到业务事件。 */
        (error: unknown): void => {
          if (!signal.aborted) stop.abort(error instanceof Error ? error : new Error("经营分析模型转发失败"));
        },
      ));
    },
  );
  const dir = await mkdtemp(join(tmpdir(), "b1-app-"));
  const socket = join(dir, "provider.sock");
  let child: ChildProcessWithoutNullStreams | undefined, exited: Promise<void> | undefined;
  const startup = setTimeout(
    /** 初始化和登记未按时完成时不再启动上游。 */
    (): void => stop.abort(new Error("经营分析进程启动超时")), 15000,
  );
  try {
    await once(server.listen(socket), "listening", { signal });
    signal.throwIfAborted();
    child = launch(binary, socket);
    /** 启动错误、管道错误和写入已关闭连接统一终止当前运行。 */
    function brokenPipe(): void {
      stop.abort(new Error("经营分析进程连接失败"));
    }
    child.on("error", brokenPipe);
    child.stdin.on("error", brokenPipe);
    child.stdout.on("error", brokenPipe);
    // 标准错误可能含有上游资料，排空独立管道，不进入应用日志和 stdout 协议。
    child.stderr.resume();
    const closed = Promise.withResolvers<void>();
    child.once("close", closed.resolve);
    exited = closed.promise;
    return await runTurn({ ...options, signal }, child.stdin, child.stdout,
      /** 等待线程标识已成功登记，释放首个模型请求。 */
      (): void => {
        clearTimeout(startup);
        ready.resolve();
      },
    );
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(startup);
    stop.abort();
    ready.resolve();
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
