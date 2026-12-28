/**
 * B1 真实模型联调的进程边界。Linux 子进程只挂载运行库、程序和本次
 * Responses 套接字，不共享宿主网络、项目目录、门店数据或个人 Codex 配置。
 * 测试进程校验模型实际收到的工具目录，并独自持有服务凭证。
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { z } from "zod";
import type { getServerRuntimeConfig } from "@/config/runtime";

/** 建立临时门店前从统一服务配置读取的联调目标，不继承门店绑定等无关配置。 */
export type AdmissionTarget = Pick<ReturnType<typeof getServerRuntimeConfig>["ai"], "a1" | "b1">;

/** 真实联调独占的进程、目标模型和资源回收入口。 */
export interface AdmissionCodex {
  child: ChildProcessWithoutNullStreams;
  model: string;
  /** 取消样本在回收进程前确认请求已断开，避免把强制退出当作中断。 */
  waitForDisconnect(): Promise<void>;
  /** 停止进程和上游请求，销毁套接字；若请求未通过边界检查则使测试失败。 */
  close(): Promise<void>;
}

const requestSchema = z.object({
  model: z.string(),
  stream: z.literal(true),
  store: z.literal(false),
  input: z.array(z.object({ type: z.string(), role: z.string().optional() })),
  tools: z.array(z.object({ type: z.literal("function"), name: z.string() })),
});

/** 在空的网络命名空间启动固定版本的 App Server，内部回环端口仅能连接本轮套接字。 */
function launch(binary: string, socket: string): ChildProcessWithoutNullStreams {
  return spawn("bwrap", [
    "--unshare-all", "--die-with-parent", "--new-session",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--ro-bind", "/usr/lib", "/usr/lib", "--symlink", "usr/lib", "/lib",
    "--ro-bind-try", "/usr/lib64", "/usr/lib64", "--symlink", "usr/lib64", "/lib64",
    "--ro-bind", "/bin/sh", "/bin/sh",
    "--ro-bind", "/usr/bin/systemd-socket-activate", "/bin/listen",
    "--ro-bind", binary, "/bin/codex", "--ro-bind", socket, "/provider.sock",
    "--dir", "/home/test/.codex", "--dir", "/work", "--chdir", "/work",
    "--", "/bin/sh", "-ec",
    '/bin/listen -l 127.0.0.1:8080 /usr/lib/systemd/systemd-socket-proxyd /provider.sock </dev/null >&2 & exec /bin/codex app-server --listen stdio:// "$@"',
    "b1-test", "-c", 'model_provider="probe"',
    "-c", 'model_providers.probe={name="probe",base_url="http://127.0.0.1:8080/v1",wire_api="responses",request_max_retries=0,stream_max_retries=0}',
    "-c", 'approval_policy="never"', "-c", 'sandbox_mode="read-only"',
    "-c", 'web_search="disabled"', "-c", "analytics.enabled=false", "-c", "check_for_update_on_startup=false",
  ], {
    env: { NODE_ENV: "test", PATH: "/bin", HOME: "/home/test", CODEX_HOME: "/home/test/.codex", LANG: "C.UTF-8" },
    timeout: 60000, killSignal: "SIGKILL",
  });
}

/** 按服务端当前模型配置启动单轮验证。上游开始返回事件流时通知调用方，回调返回 true 时停止读取并等待子进程断开。 */
export async function startAdmissionCodex(
  target: AdmissionTarget,
  tools: string[],
  onStream: () => boolean,
): Promise<AdmissionCodex> {
  const { a1: { baseUrl, apiKey }, b1: { model } } = target;
  if (!apiKey || new URL(baseUrl).protocol !== "https:") throw new Error("联调需要百炼密钥和 HTTPS 模型地址");
  const binary = await realpath(execFileSync("which", ["codex"], { encoding: "utf8" }).trim());
  const dir = await mkdtemp(join(tmpdir(), "b1-codex-"));
  const socket = join(dir, "provider.sock");
  const stop = new AbortController();
  let failure: Error | undefined;
  let requests = 0;
  const transfers: Promise<void>[] = [];
  let disconnected = false;

  /** 仅转发本轮指定模型和工具的流式请求，禁止重定向、第三方请求头及无限重试。 */
  async function forward(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST" || request.url !== "/v1/responses" || ++requests > 4) {
      throw new Error("模型请求超出本轮范围或数量限制");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      if (!Buffer.isBuffer(chunk) || (size += chunk.length) > 65536) throw new Error("模型请求超过样本上限");
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString("utf8");
    const parsed = requestSchema.safeParse(JSON.parse(body));
    if (!parsed.success || parsed.data.model !== model || parsed.data.tools.length !== tools.length) {
      throw new Error("实际模型、工具范围或流式参数不符合联调契约");
    }
    const input = parsed.data.input;
    if (input[0]?.role !== "developer" || input[1]?.role !== "developer" || input[2]?.role !== "user") {
      throw new Error("发现额外启动上下文");
    }
    for (const item of input.slice(3)) {
      if (item.role && item.role !== "assistant") throw new Error("出现额外用户或开发者输入");
    }
    const visible = new Set<string>();
    for (const tool of parsed.data.tools) visible.add(tool.name);
    for (const name of tools) if (!visible.has(name)) throw new Error("模型收到未授权的工具目录");
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(45000)]);
    const upstream = await fetch(baseUrl.replace(/\/$/, "") + "/responses", {
      method: "POST", body, redirect: "error", signal,
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
    });
    if (!upstream.ok || !upstream.body || !upstream.headers.get("content-type")?.startsWith("text/event-stream")) {
      await upstream.body?.cancel();
      throw new Error("模型未返回事件流，HTTP " + upstream.status);
    }
    if (onStream()) {
      const closed = once(response, "close", { signal: AbortSignal.timeout(5000) });
      await Promise.all([closed, upstream.body.cancel()]);
      disconnected = true;
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    await upstream.body.pipeTo(Writable.toWeb(response), { signal });
  }

  const server = createServer({ requestTimeout: 10000 },
    /** 用单轮错误结束失败的转发，不输出模型载荷、凭据或原始错误响应。 */
    (request: IncomingMessage, response: ServerResponse): void => {
      transfers.push(forward(request, response).catch(
        /** 中断后丢弃已取消的流；其余转发错误交给测试调用方。 */
        (error: unknown): void => {
          if (!stop.signal.aborted) {
            failure = error instanceof Error ? error : new Error("联调转发失败");
            response.destroy();
          }
        },
      ));
    },
  );

  /** 在取消回执到达后等待流连接自行结束，超时算失败。 */
  async function waitForDisconnect(): Promise<void> {
    await Promise.all(transfers);
    if (!disconnected) throw new Error("App Server 未在取消后断开模型请求");
  }

  let child: ChildProcessWithoutNullStreams | undefined;

  /** 在启动失败、超时和回合结束后统一回收沙箱及本次上游连接。 */
  async function close(): Promise<void> {
    stop.abort();
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "close");
        child.kill("SIGKILL");
        await exited;
      }
    } finally {
      server.closeAllConnections();
      if (server.listening) await server[Symbol.asyncDispose]();
      await Promise.all(transfers);
      await rm(dir, { recursive: true, force: true });
    }
    if (failure) throw failure;
  }

  try {
    await once(server.listen(socket), "listening");
    child = launch(binary, socket);
    child.stderr.resume();
    child.stdin.on("error",
      /** 子进程提前退出时把写管道错误带回本条测试，避免未捕获的 EPIPE。 */
      (error: Error): void => { failure ??= error; },
    );
    await once(child, "spawn");
    return { child, model, waitForDisconnect, close };
  } catch (error) {
    await close();
    throw error;
  }
}
