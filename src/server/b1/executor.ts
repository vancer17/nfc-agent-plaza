/**
 * B1 执行进程。每个任务槽独立长轮询、续租和回传，只有服务端可改变业务状态。
 * 服务身份、运行票据、单轮工具授权和模型凭据分别用于各自的连接。
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { getB1WorkerConfig } from "../../config/runtime.ts";
import {
  controlSchema, copyJobSchema, executionLimits, imageResponseSchema, jobSchema, reportSchema, storeToolHeader,
  type Control, type ExecutionRequest, type Job, type RunReport,
} from "../../domain/b1/execution.ts";
import { MissingAnswerError, type ToolReply } from "./app-server-protocol.ts";
import { ImageInputError, isUserInputTool, ProviderError, runAppServer } from "./app-server.ts";
import { analysisTool, analyzeFiles } from "./analysis-worker.ts";
import { generateChatCopy } from "./chat-copy-worker.ts";

/** 仅包含执行服务所需的已校验配置。 */
type WorkerConfig = ReturnType<typeof getB1WorkerConfig> & {
  /** 仅在工作台确认任务领取请求或续租后更新健康状态。 */
  heartbeat?(): void;
};
const captureResponse = z.strictObject({ processed: z.boolean() });
const claimResponse = z.strictObject({ job: jobSchema.nullable() });
const copyResponse = z.strictObject({ job: copyJobSchema.nullable() });
/** 单次查询须覆盖受限的工作簿处理、地图查询和快照导出，仍受单轮总时限约束。 */
const toolTimeoutMs = 90000;

/** 记录运行归属和有限堆栈。外部错误正文可能包含原始资料，不写入日志。 */
function logFailure(stage: string, error: unknown, job?: Job): void {
  console.error("[B1] " + stage, { runId: job?.runId, attempt: job?.attempt,
    error: error instanceof Error ? error.name : "unknown",
    frames: error instanceof Error ? error.stack?.match(/^ +at .+$/gm)?.slice(0, 5) : undefined });
}

/** 领取只发一次。续租和回执遇到传输故障或服务端暂时失败，最多重发一次原请求，禁止改键重试。 */
async function post(config: WorkerConfig, request: ExecutionRequest, signal?: AbortSignal): Promise<unknown> {
  const body = JSON.stringify(request);
  const claim = request.op === "claim" || request.op === "capture" || request.op === "claimCopy";
  for (let retry = 0; retry <= (claim ? 0 : 1); retry++) {
    const timeout = AbortSignal.timeout(request.op === "capture" ? 220000 : claim || request.op === "image" ? 10000 : 3000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let status: number | undefined;
    try {
      const response = await fetch(config.origin + "/api/internal/b1/execution", {
        method: "POST", body, redirect: "error", signal: deadline,
        headers: { Authorization: "Bearer " + config.token, "Content-Type": "application/json" },
      });
      if (response.ok) return await response.json();
      status = response.status;
      await response.body?.cancel();
    } catch (error) {
      signal?.throwIfAborted();
      if (claim || retry) throw error;
    }
    if (status && (claim || retry || status < 500)) throw new Error("执行请求被拒绝，HTTP " + status);
    await delay(150, undefined, { signal });
  }
  throw new Error("执行服务未确认运行请求");
}

/** 仅连接受控经营工具端点。SDK 的可选独立推送通道不适用于这里的无状态 POST 路由。 */
async function connectTools(client: Client, origin: string, access: string, signal: AbortSignal): Promise<void> {
  const url = new URL("/api/b1/store-tools", origin);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { [storeToolHeader]: access }, redirect: "error" },
    /** 工具请求只走绑定地址，租约结束时连同上游 HTTP 请求一并中止。 */
    fetch: async (target: string | URL, init?: RequestInit): Promise<Response> => {
      if (String(target) !== url.href || init?.method !== "POST") return new Response(null, { status: 405 });
      if (typeof init.body === "string" && Buffer.byteLength(init.body) > executionLimits.toolInputBytes) {
        return new Response(null, { status: 413 });
      }
      const signals = [signal, AbortSignal.timeout(toolTimeoutMs)];
      if (init.signal) signals.push(init.signal);
      return fetch(url, { ...init, redirect: "error", signal: AbortSignal.any(signals) });
    },
  });
  await client.connect(transport, { signal, timeout: toolTimeoutMs });
}

/** 原生输入、正文中的图块位置及逐包核验凭据由同一批受信读取派生。 */
type Prepared = {
  prompt: string; images: string[]; refs: Extract<RunReport, { kind: "sending" }>["images"];
};

/** 串行按本次尝试读取图片，避免并行解码放大内存。单项失败保留原序号并显式告知，图像本身不进入文字。 */
async function prepareInput(config: WorkerConfig, job: Job, signal: AbortSignal): Promise<Prepared> {
  const prepared: Prepared = { prompt: job.prompt, images: [], refs: [] };
  if (!job.images) return prepared;
  const attached = [], failed = [];
  const { runId, attempt, ticket } = job;
  for (const image of job.images) {
    const response = imageResponseSchema.parse(await post(config, { op: "image", runId, attempt, ticket, image }, signal));
    if (image.id !== response.id || image.position !== response.position || image.version !== response.version) {
      throw new Error("图块与本次许可版本不符");
    }
    const ref = { 文件序号: image.position, 版本: image.version, id: image.id };
    if (!response.content) {
      failed.push(ref);
      continue;
    }
    const { url, digest } = response.content;
    if (createHash("sha256").update(url).digest("hex") !== digest) throw new Error("图块校验失败");
    prepared.images.push(url);
    prepared.refs.push({ ...image, digest });
    attached.push({ 图块: prepared.images.length, ...ref });
  }
  prepared.prompt = JSON.stringify({
    ...z.record(z.string(), z.unknown()).parse(JSON.parse(job.prompt)),
    随附图片: attached, 处理失败未发送的图片: failed.length ? failed : undefined,
  });
  return prepared;
}

/** 持有单轮租约运行受控工具和模型。仅在进程退出后提交终态，失租则停止回传。 */
export async function executeJob(config: WorkerConfig, job: Job, shutdown: AbortSignal): Promise<void> {
  const { runId, attempt, ticket } = job;
  const lease = { runId, attempt, ticket };
  const control: Control = { state: "running" };
  const stop = new AbortController(), timeout = AbortSignal.timeout(executionLimits.lifetimeMs);
  const signal = AbortSignal.any([shutdown, timeout, stop.signal]);
  const client = new Client({ name: "b1-worker", version: "1" });
  let eventKey = 0, pending = "", lastSent = 0;
  let sending = Promise.resolve();

  /** 续租和业务回执都可撤销本轮权限，迟到的继续运行通知不能逆转正在停止的状态。 */
  function apply(next: Control): void {
    if (next.state === "running" || control.state === "closed") return;
    control.state = next.state;
    stop.abort();
  }

  /** 代理和原生消息共用按序回执队列。已分配的键必须对账完毕，不能在取消时跳号。 */
  function report(event: RunReport, active?: AbortSignal): Promise<void> {
    sending = sending.then(
      /** 排到本条时重新核验中止状态，未确认的请求禁止继续派发。 */
      async (): Promise<void> => {
        active?.throwIfAborted();
        const validated = reportSchema.parse(event);
        try {
          const reply = await post(config, { ...lease, op: "report", eventKey: ++eventKey, event: validated });
          const next = controlSchema.parse(reply);
          if (validated.kind === "settled") control.resourceHint = next.resourceHint;
          apply(next);
        } catch (error) {
          logFailure("运行回执未确认", error, job);
          apply({ state: "closed" });
          throw error;
        }
      },
    );
    return sending;
  }

  /** 同一个租约只会有一个续租请求在途，网络异常时及时停用工具和子进程。 */
  async function renew(): Promise<void> {
    try {
      while (!signal.aborted) {
        await delay(1000, undefined, { signal });
        const response = await post(config, { ...lease, op: "renew" }, signal);
        apply(controlSchema.parse(response));
        config.heartbeat?.();
      }
    } catch (error) {
      if (!signal.aborted) {
        logFailure("续租失败，已终止运行", error, job);
        apply({ state: "closed" });
      }
    }
  }

  /** 首片即时送达，后续合并相邻短片，减少逐字请求和事件写入。 */
  async function flush(): Promise<void> {
    if (!pending) return;
    const text = pending;
    pending = "";
    await report({ kind: "delta", text }, signal);
    lastSent = Date.now();
  }

  // 在连接工具和启动原生进程之前，校验实际部署端点和模型是否仍与工作台公示的一致。
  if (job.processorId !== config.processorId) {
    await report({ kind: "failed", reason: "processor_changed" });
    return;
  }
  const heartbeat = renew();
  let terminal: RunReport;
  let directory: string | undefined;
  let preparing = Boolean(job.images);
  try {
    const prepared = await prepareInput(config, job, signal);
    if (job.imagesOnly && !prepared.images.length) throw new Error("没有可用的图片");
    preparing = false;
    await connectTools(client, config.origin, job.access, signal);
    const listed = await client.listTools(undefined, { signal, timeout: toolTimeoutMs });
    if (listed.nextCursor) throw new Error("本轮经营工具目录不完整");
    const tools = [];
    for (const { name, description, inputSchema } of listed.tools) {
      if (isUserInputTool(name)) continue;
      if (!description) throw new Error("经营工具缺少说明");
      tools.push({ name, description, inputSchema });
    }
    const canRead = tools.some(
      /** 沿用业务目录授予的原件读取权限。 */
      (tool: { name: string }): boolean => tool.name === "open_workspace_file",
    );
    // 每次运行从空目录开始。跨店只开放离线计算，不注册任何资料装载和交付权限。
    directory = await mkdtemp(join(tmpdir(), "b1-work-"));
    const workspace = { input: join(directory, "input"), work: join(directory, "work") };
    await mkdir(workspace.input);
    await mkdir(workspace.work);
    if (canRead) tools.push(analysisTool);
    const text = await runAppServer({
      workspace,
      /** 原生运行事件仅登记工具种类和标识，不上传程序、路径和标准输出。 */
      async activity(callId: string, operation: "exec_command" | "view_image"): Promise<void> {
        await report({ kind: "activity", callId, operation }, signal);
      },
      binary: config.binary, model: config.model, baseUrl: config.baseUrl, apiKey: config.apiKey,
      native: job.native && { ...job.native, root: config.threadDir },
      instructions: job.instructions, prompt: prepared.prompt, images: prepared.images, tools, signal,
      /** 按实际请求体逐包复查授权，停止或失租时不能继续外发。 */
      beforeSend: async (packet: { sequence: number; bodyBytes: number; imageBytes: number }): Promise<void> => {
        await report({ kind: "sending", ...packet, images: prepared.refs }, signal);
        signal.throwIfAborted();
      },
      /** 在原生进程接触上游结果前登记接收凭据。 */
      received: async (sequence: number): Promise<void> => {
        await report({ kind: "received", sequence }, signal);
        signal.throwIfAborted();
      },
      /** 上游单包结算独立于原生累计用量，必须在开放终帧前完成。 */
      settled: async (packet: { sequence: number; responseBytes: number; input?: number; output?: number }): Promise<void> => {
        await report({ kind: "settled", ...packet }, signal);
        signal.throwIfAborted();
      },
      /** 工作台必须先确认派发检查点，之后代理才会发送首个模型请求。 */
      started: async (thread: string, turn: string): Promise<void> => report({ kind: "started", thread, turn }, signal),
      /** 接收已确认的可见回答，按时间或字符数合并后回传。 */
      delta: async (text: string): Promise<void> => {
        pending += text;
        if (pending.length >= 128 || Date.now() - lastSent >= 100) await flush();
      },
      /** 仅转发受控清单中的调用，业务 MCP 自行校验参数和权限。 */
      call: async (callId: string, name: string, args: unknown): Promise<ToolReply> => {
        const input = z.record(z.string(), z.unknown()).safeParse(args);
        if (!input.success) return { success: false, text: "请使用对象形式的工具参数。" };
        if (name === analysisTool.name) {
          if (!canRead) return { success: false, text: "跨店计算不开放原件。" };
          return { ...await analyzeFiles(config, job.access, callId, input.data, signal, workspace), resourceHint: control.resourceHint };
        }
        let receipt: z.infer<typeof CallToolResultSchema>;
        try {
          receipt = CallToolResultSchema.parse(await client.callTool({
            name, arguments: input.data, _meta: { callId },
          }, undefined, { signal, timeout: toolTimeoutMs }));
        } catch (error) {
          if (error instanceof StreamableHTTPError && error.code === 413) {
            return { success: false, text: "单次工具请求过大，请缩小内容或分批提交。", resourceHint: control.resourceHint };
          }
          throw error;
        }
        const block = receipt.content[0];
        if (block?.type !== "text" || receipt.content.length !== 1) throw new Error("经营工具回执格式无效");
        if (Buffer.byteLength(block.text) > executionLimits.receiptBytes) return { success: false, text: "本次结果过大，请缩小查询范围。" };
        return { success: !receipt.isError, text: block.text, resourceHint: control.resourceHint };
      },
      /** 登记原生线程累计用量，先交付前序正文以保持事件顺序。 */
      usage: async (input: number, output: number): Promise<void> => {
        await flush();
        await report({ kind: "usage", input, output }, signal);
      },
    });
    await flush();
    terminal = reportSchema.parse({ kind: "done", text });
  } catch (error) {
    if (!signal.aborted) logFailure("经营分析执行失败", error, job);
    terminal = { kind: "failed", reason: shutdown.aborted ? "shutdown" : timeout.aborted ? "lifetime"
      : error instanceof ProviderError ? error.reason
      : preparing || error instanceof ImageInputError ? "image_unavailable" : error instanceof MissingAnswerError ? "answer_missing" : "runtime" };
  } finally {
    stop.abort();
    await heartbeat;
    if (directory) await rm(directory, { force: true, recursive: true, maxRetries: 2 });
    await client.close();
    // 反向调用可能在中断的同时结束，等待已发送的回执完成有限重传后再确定终态。
    await Promise.allSettled([sending]);
    sending = Promise.resolve();
  }
  if (control.state === "closed") return;
  if (control.state === "stopping") terminal = { kind: "stopped" };
  await report(terminal);
  if (terminal.kind !== "stopped" && control.state === "stopping") await report({ kind: "stopped" });
}

/** 每个执行槽串行长轮询、执行和清理。服务不可达时有限退避，停止信号唤醒轮询和等待。 */
async function runSlot(config: WorkerConfig, signal: AbortSignal, task: "capture" | "claim" | "copy"): Promise<void> {
  let backoff = 0;
  while (!signal.aborted) {
    try {
      if (task === "copy") {
        const { processorId } = config;
        const { job } = copyResponse.parse(await post(config, { op: "claimCopy", processorId }, signal));
        if (job) {
          const result = await generateChatCopy(config, job, signal);
          await post(config, { op: "finishCopy", id: job.id, processorId, result }, signal);
        } else await delay(1000, undefined, { signal });
        backoff = 0;
        continue;
      }
      if (task === "capture") {
        const { processed } = captureResponse.parse(await post(config, { op: "capture" }, signal));
        if (!processed) await delay(2000, undefined, { signal });
        backoff = 0;
        continue;
      }
      const { job } = claimResponse.parse(await post(config, { op: "claim" }, signal));
      config.heartbeat?.();
      if (job) {
        console.info("[B1] 领取经营分析任务", { runId: job.runId, attempt: job.attempt });
        await executeJob(config, job, signal);
        console.info("[B1] 经营分析任务已回收", { runId: job.runId, attempt: job.attempt });
      } else await delay(200, undefined, { signal });
      backoff = 0;
    } catch (error) {
      if (signal.aborted) return;
      if (!backoff) logFailure("任务服务异常，稍后重试", error);
      backoff = Math.min(10000, backoff ? backoff * 2 : 1000);
      try { await delay(backoff, undefined, { signal }); }
      catch (cause) { if (!signal.aborted) throw cause; }
    }
  }
}

/** 按已校验的并发数启动固定任务槽，服务退出前等待所有已领取运行收尾。 */
export async function runWorker(config: WorkerConfig, signal: AbortSignal): Promise<void> {
  // 整理和展示文案各占一个独立槽，避免阻塞经营问答或续租。
  const slots = [runSlot(config, signal, "capture"), runSlot(config, signal, "copy")];
  for (let i = 0; i < config.concurrency; i++) slots.push(runSlot(config, signal, "claim"));
  await Promise.all(slots);
}
