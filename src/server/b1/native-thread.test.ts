// @vitest-environment node
/**
 * B1 原生线程契约。只在指定固定二进制时运行。独立挂载合成状态目录，
 * 仅以本机 Responses 事件流替代模型，直接观察恢复、压缩、记忆读写与图像重发的实际边界。
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import sharp from "sharp";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { respond } from "@/test/b1-responses";
import { baseInstructions } from "./app-server-protocol";

const binary = process.env.B1_CODEX_BINARY;
const start = { model: "qwen3.5-plus", environments: [], ephemeral: false,
  baseInstructions, developerInstructions: "仅讨论合成门店资料。" };
const nativeThread = z.object({ id: z.string().min(1), ephemeral: z.boolean(), cwd: z.string() });
const thread = z.object({ thread: nativeThread.extend({ ephemeral: z.literal(false) }) });
const progress = z.object({ threadId: z.string(), turn: z.object({ id: z.string().min(1), status: z.string() }) });
const envelope = z.object({
  id: z.number().optional(), method: z.string().optional(), params: z.unknown().optional(),
  result: z.unknown().optional(), error: z.object({ code: z.number(), message: z.string() }).optional(),
});

/** 测试只顺序发出单条请求，结果由场景按所需字段校验，不实现重试或工具调度。 */
type Request = (method: string, params: object) => Promise<unknown>;

/** 截获原生模型请求，可按实际可见的工具返回合成调用。各用例的目录和套接字在所有进程关闭后删除。 */
async function receiver(reply?: (response: ServerResponse, tools: unknown[]) => void): Promise<{ root: string; inputs: string[] }> {
  const root = await mkdtemp(join(tmpdir(), "b1-thread-"));
  const inputs: string[] = [];
  const server = createServer(
    /** 本地回复包含本次请求序号，使下一次出站可区分不同助手答复。 */
    (req: IncomingMessage, res: ServerResponse): void => {
      void text(req).then(
        /** 只保存合成消息，不在测试输出中打印整包。 */
        (body: string): void => {
          const packet = z.object({ input: z.array(z.unknown()), tools: z.array(z.unknown()).optional() }).parse(JSON.parse(body));
          inputs.push(JSON.stringify(packet.input));
          if (reply) reply(res, packet.tools ?? []);
          else respond(res, false, undefined, {}, "合成答复第" + inputs.length + "次");
        },
      ).catch(
        /** 解析或读取失败时断开本次请求，让原生回合以失败终止。 */
        (): void => { res.destroy(); },
      );
    },
  );
  onTestFinished(
    /** 在测试失败时同样释放监听句柄、原生存储与图片。 */
    async (): Promise<void> => {
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
      await rm(root, { recursive: true, force: true });
    },
  );
  await once(server.listen(join(root, "model.sock")), "listening");
  return { root, inputs };
}

/** 仅向子进程挂载本次授权的合成目录及本机模型套接字。结束时强制退出，下一次必须从磁盘恢复。 */
async function session<T>(root: string, tenant: string, scenario: (request: Request) => Promise<T>): Promise<T> {
  if (!binary) throw new Error("缺少固定版本的 Codex");
  const state = join(root, tenant);
  await mkdir(state, { recursive: true });
  const proc = spawn("/usr/bin/bwrap", [
    "--unshare-all", "--die-with-parent", "--new-session", "--dev", "/dev", "--tmpfs", "/tmp",
    "--symlink", "/bin/codex", "/proc/self/exe", "--ro-bind", "/usr/lib", "/usr/lib", "--symlink", "usr/lib", "/lib",
    "--ro-bind-try", "/usr/lib64", "/usr/lib64", "--symlink", "usr/lib64", "/lib64",
    "--ro-bind", binary, "/bin/codex", "--ro-bind", "/bin/sh", "/bin/sh",
    "--ro-bind", "/usr/bin/systemd-socket-activate", "/bin/listen", "--ro-bind", join(root, "model.sock"), "/model.sock",
    "--bind", state, "/home/runner/.codex", "--dir", "/work", "--chdir", "/work", "--", "/bin/sh", "-ec",
    '/bin/listen -l 127.0.0.1:8080 /usr/lib/systemd/systemd-socket-proxyd /model.sock </dev/null >&2 & exec /bin/codex app-server --listen stdio:// "$@"',
    "probe", "-c", 'model_provider="plaza"',
    "-c", 'model_providers.plaza={name="plaza",base_url="http://127.0.0.1:8080/v1",wire_api="responses",request_max_retries=0,stream_max_retries=0}',
    "-c", 'approval_policy="never"', "-c", 'sandbox_mode="read-only"', "-c", 'web_search="disabled"',
  ], {
    env: { NODE_ENV: "test", HOME: "/home/runner", CODEX_HOME: "/home/runner/.codex", PATH: "/bin", LANG: "C.UTF-8" },
    timeout: 10000, killSignal: "SIGKILL",
  });
  const closed = new Promise<void>(
    /** 启动失败时也等管道全部关闭，避免异步错误游离于测试之外。 */
    (resolve: () => void): void => { proc.once("close", resolve); },
  );
  proc.stderr.resume();
  const lines = createInterface({ input: proc.stdout });
  const events = lines[Symbol.asyncIterator]();
  let id = 0, failure: Error | undefined;
  /** 子进程异常先解除读取等待，由当前请求报告原始错误。 */
  function abort(error: Error): void {
    failure ??= error;
    lines.close();
  }
  proc.on("error", abort);
  proc.stdin.on("error", abort);
  proc.stdout.on("error", abort);
  /** 回合与压缩以归属于当前线程的成功终态为准。模型合成流无需任何反向操作。 */
  async function request(method: string, params: object): Promise<unknown> {
    proc.stdin.write(JSON.stringify({ method, params, id: ++id }) + "\n");
    let result: unknown, turnId: string | undefined;
    for (;;) {
      const line = await events.next();
      if (failure) throw failure;
      if (line.done) throw new Error("原生进程提前结束 " + method);
      const event = envelope.parse(JSON.parse(line.value));
      if (event.method && event.id !== undefined) throw new Error("出现预期外的原生请求 " + event.method);
      if (!event.method) {
        expect(event.id).toBe(id);
        if (event.error) throw new Error(event.error.code + " " + event.error.message);
        result = event.result;
        if (method !== "turn/start" && method !== "thread/compact/start") return result;
      } else if (event.method === "turn/started" || event.method === "turn/completed") {
        const { threadId, turn } = progress.parse(event.params);
        expect(params).toMatchObject({ threadId });
        if (event.method === "turn/started") {
          turnId = turn.id;
          continue;
        }
        expect(turn.id).toBe(turnId);
        expect(turn.status).toBe("completed");
        if (method === "turn/start") expect(result).toMatchObject({ turn: { id: turnId } });
        else expect(method).toBe("thread/compact/start");
        return result;
      }
    }
  }
  try {
    const init = await request("initialize", { clientInfo: { name: "plaza", version: "1" }, capabilities: { experimentalApi: true } });
    expect(init).toMatchObject({ userAgent: expect.stringContaining("/0.180.0 ") });
    proc.stdin.write('{"method":"initialized","params":{}}\n');
    return await scenario(request);
  } finally {
    proc.kill("SIGKILL");
    lines.close();
    await closed;
  }
}

/** 每次只发当前消息，不在测试输入中补写前一问或助手应答。 */
function turn(threadId: string, message: string, url?: string): object {
  return { threadId, input: [{ type: "text", text: message }, ...(url ? [{ type: "image", url }] : [])] };
}

it.skipIf(!binary)("原生多轮包含先前问答，冷恢复依赖私有状态目录，删除后不可再恢复",
  /** 两个目录即使知道对方线程编号也不能继续或列举该对话。 */
  async (): Promise<void> => {
    const { root, inputs } = await receiver();
    const threadId = await session(root, "first",
      /** 固定版本不允许把当前动态工具隔离策略直接迁入持久线程。 */
      async (send: Request): Promise<string> => {
        await expect(send("thread/start", { ...start, isolatedDynamicTools: true })).rejects.toThrow(/-32600.*ephemeral/);
        const { id } = thread.parse(await send("thread/start", start)).thread;
        await send("turn/start", turn(id, "茶室等候区如何改善？"));
        await send("turn/start", turn(id, "家庭为主。"));
        expect(inputs[1]).toMatch(/茶室等候区如何改善？.*合成答复第1次.*家庭为主。/);
        return id;
      },
    );
    await session(root, "second",
      /** 查询和恢复均不能从另一个临时挂载中取得资料。 */
      async (send: Request): Promise<void> => {
        await expect(send("thread/resume", { threadId })).rejects.toThrow(/-32600/);
        await expect(send("thread/turns/list", { threadId })).rejects.toThrow(/-32600/);
        expect(await send("thread/list", {})).toMatchObject({ data: [] });
        expect(await send("thread/search", { searchTerm: "茶室" })).toMatchObject({ data: [] });
        await expect(send("thread/delete", { threadId })).rejects.toThrow(/-32600/);
      },
    );
    await session(root, "first",
      /** 重新加载原始挂载，恢复本身不产生生成请求。 */
      async (send: Request): Promise<void> => {
        expect(await send("thread/list", {})).toMatchObject({ data: [{ id: threadId }] });
        expect(await send("thread/search", { searchTerm: "茶室" })).toMatchObject({ data: [{ thread: { id: threadId } }] });
        expect(thread.parse(await send("thread/resume", { threadId, excludeTurns: true })).thread.id).toBe(threadId);
        expect(inputs).toHaveLength(2);
        await send("turn/start", turn(threadId, "第二条具体说说。"));
        expect(inputs[2]).toMatch(/家庭为主。.*合成答复第2次.*第二条具体说说。/);
      },
    );
    await session(root, "first",
      /** 直接删除已落盘的线程，验证没有历史重放和重复生成。 */
      async (send: Request): Promise<void> => {
        await send("thread/delete", { threadId });
        await expect(send("thread/resume", { threadId })).rejects.toThrow(/-32600/);
        expect(inputs).toHaveLength(3);
      },
    );
  }, 30000,
);

it.skipIf(!binary)("持久线程在续聊和压缩时重发历史图块，仅本问许可必须隔离",
  /** 固定版本的负向能力证据。所有图块均为纯色合成样本，仅发送到本机接收端。 */
  async (): Promise<void> => {
    const { root, inputs } = await receiver();
    const bytes = await sharp({ create: { width: 80, height: 60, channels: 3, background: "red" } }).png().toBuffer();
    const image = "data:image/png;base64," + bytes.toString("base64");
    const threadId = await session(root, "photo",
      /** 第二问没有图像参数，实际模型包仍带原图。 */
      async (send: Request): Promise<string> => {
        const { id } = thread.parse(await send("thread/start", start)).thread;
        await send("turn/start", turn(id, "色卡甲", image));
        await send("turn/start", turn(id, "继续"));
        expect(inputs[1]).toContain(image);
        return id;
      },
    );
    await session(root, "photo",
      /** 原生压缩自身也可能外发原图，不能把它当成撤权操作。 */
      async (send: Request): Promise<void> => {
        await send("thread/resume", { threadId, excludeTurns: true });
        await send("turn/start", turn(threadId, "再次讨论"));
        expect(inputs[2]).toContain(image);
        await send("thread/compact/start", { threadId });
        expect(inputs[3]).toContain(image);
      },
    );
    await session(root, "photo",
      /** 压缩产物在下一次冷恢复后仍属于原线程的可用上下文。 */
      async (send: Request): Promise<void> => {
        await send("thread/resume", { threadId, excludeTurns: true });
        await send("turn/start", turn(threadId, "接着说"));
        expect(inputs[4]).toContain("合成答复第4次");
      },
    );
    await session(root, "clean",
      /** 只在全新线程引用明确获准的合成问答文字，不带入图片或压缩产物。 */
      async (send: Request): Promise<void> => {
        const { id } = thread.parse(await send("thread/start", start)).thread;
        await send("turn/start", turn(id, "沿用“色卡甲”和“合成答复第1次”。补充家庭聚餐为主。"));
        expect(inputs).toHaveLength(6);
        expect(inputs[5]).toMatch(/色卡甲.*合成答复第1次.*家庭聚餐为主/);
        expect(inputs[5]).not.toMatch(/input_image|data:image|合成答复第[2-5]次|再次讨论/);
      },
    );
  }, 30000,
);

/** 固定 v2 并关闭自动提炼。仅在独立合成目录测试已有摘要与显式工具，避免依赖后台空闲时间。 */
async function memoryHome(root: string, scope: string, use: boolean): Promise<string> {
  const home = join(root, scope);
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "config.toml"), [
    "[features]", "memories = true", "[memories]", 'version = "v2"', "generate_memories = false",
    "dedicated_tools = true", "use_memories = " + use,
  ].join("\n"));
  return home;
}

it.skipIf(!binary)("同一原生空间可查到其他会话，但新会话只收到已有摘要，临时线程也会读取",
  /** 摘要标记和旧用户消息互不相干，只验证读取，不用预置文件证明自动生成。 */
  async (): Promise<void> => {
    const { root, inputs } = await receiver();
    const home = await memoryHome(root, "store", true);
    const prior = "合成预算标记B170", marker = "合成偏好标记P826";
    const source = await session(root, "store",
      /** 首次只提交独有的原文，供下一进程核对搜索与注入是否独立。 */
      async (send: Request): Promise<string> => {
        const { id } = thread.parse(await send("thread/start", start)).thread;
        await send("turn/start", turn(id, prior));
        return id;
      },
    );
    await mkdir(join(home, "memories_v2"), { recursive: true });
    await writeFile(join(home, "memories_v2", "memory_summary.md"), marker);
    await session(root, "store",
      /** 即便禁止生成，已有摘要仍可能进入不同工作目录的新对话和临时对话。 */
      async (send: Request): Promise<void> => {
        expect(await send("thread/search", { searchTerm: prior })).toMatchObject({ data: [{ thread: { id: source } }] });
        for (const ephemeral of [false, true]) {
          const result = await send("thread/start", { ...start, ephemeral, cwd: "/tmp" });
          const { thread: created } = z.object({ thread: nativeThread }).parse(result);
          expect(created).toMatchObject({ ephemeral, cwd: "/tmp" });
          const { id } = created;
          expect(id).not.toBe(source);
          expect(await send("thread/memory/read", { threadId: id })).toEqual({ summary: marker });
          const before = inputs.length;
          await send("turn/start", turn(id, "如何改善周中客流？"));
          expect(inputs).toHaveLength(before + 1);
          expect(inputs[before]).toContain(marker);
          expect(inputs[before]).not.toContain(prior);
        }
      },
    );
    await memoryHome(root, "store", false);
    await session(root, "store",
      /** 关闭使用只对照全新对话的注入行为，原生历史依然存在。 */
      async (send: Request): Promise<void> => {
        const { id } = thread.parse(await send("thread/start", start)).thread;
        expect(await send("thread/memory/read", { threadId: id })).toEqual({ summary: null });
        const before = inputs.length;
        await send("turn/start", turn(id, "如何改善周中客流？"));
        expect(inputs).toHaveLength(before + 1);
        expect(inputs[before]).not.toContain(marker);
        expect(await send("thread/search", { searchTerm: prior })).toMatchObject({ data: [{ thread: { id: source } }] });
      },
    );
  }, 30000,
);

it.skipIf(!binary)("关闭自动提炼仍可显式写记忆，重置后新检索为空但已读取的线程仍携带旧回执",
  /** 只模拟模型的工具选择。写入、搜索、删除、重置和冷恢复全部由真实 App Server 执行。 */
  async (): Promise<void> => {
    const marker = "合成预订标记R639", query = "周三包桌";
    let action: "add_ad_hoc_note" | "search" | undefined;
    const { root, inputs } = await receiver(
      /** 每次只发起一次指定调用，续包由原生工具填入实际结果。 */
      (res: ServerResponse, tools: unknown[]): void => {
        const name = action;
        action = undefined;
        if (!name) return respond(res, false);
        const catalog = z.object({ name: z.literal("memories"), tools: z.array(z.object({ name: z.string() })) });
        for (const tool of tools) {
          const item = catalog.safeParse(tool);
          if (!item.success) continue;
          for (const entry of item.data.tools) {
            if (entry.name !== name) continue;
            const args = name === "search" ? { queries: [query] }
              : { filename: "2026-01-01T00-00-00-booking.md", note: query + " " + marker };
            return respond(res, true, { namespace: item.data.name, name }, args, undefined, name);
          }
        }
        respond(res, false);
      },
    );
    await memoryHome(root, "store", true);
    await memoryHome(root, "private", true);
    const source = await session(root, "store",
      /** 禁止自动生成并未撤销显式记忆工具的写权限。 */
      async (send: Request): Promise<string> => {
        const { id } = thread.parse(await send("thread/start", start)).thread;
        action = "add_ad_hoc_note";
        await send("turn/start", turn(id, "请保存预订备注。"));
        return id;
      },
    );
    /** 按调用编号从新回执或恢复后的历史提取命中内容。工具失败或缺少回执不能算作空结果。 */
    function matches(input: string): { content: string }[] {
      const receipt = z.object({ type: z.literal("function_call_output"), call_id: z.literal("search"), output: z.string() });
      const items = z.array(z.unknown()).parse(JSON.parse(input));
      for (const item of items) {
        const result = receipt.safeParse(item);
        if (!result.success) continue;
        const output = z.object({ matches: z.array(z.object({ content: z.string() })) });
        return output.parse(JSON.parse(result.data.output)).matches;
      }
      throw new Error("未发现原生记忆检索回执");
    }
    /** 用不带标记的新问题检索，区分本次实际命中与历史内容。 */
    async function search(send: Request, expected: boolean): Promise<string> {
      const { id } = thread.parse(await send("thread/start", start)).thread;
      const before = inputs.length;
      action = "search";
      await send("turn/start", turn(id, query + "有什么安排？"));
      expect(inputs).toHaveLength(before + 2);
      expect(inputs[before]).not.toContain(marker);
      const found = matches(inputs[before + 1]);
      if (expected) expect(found).toContainEqual({ content: expect.stringContaining(marker) });
      else expect(found).toEqual([]);
      return id;
    }
    await session(root, "private",
      /** 独立目录即使启用相同的原生工具也不能搜索本店记忆。 */
      async (send: Request): Promise<string> => search(send, false),
    );
    const reader = await session(root, "store",
      /** 单删写入来源会话，已保存的独立记忆仍可被另一会话检索。 */
      async (send: Request): Promise<string> => {
        await send("thread/delete", { threadId: source });
        await expect(send("thread/resume", { threadId: source })).rejects.toThrow(/-32600/);
        return search(send, true);
      },
    );
    await session(root, "store",
      /** 重置整个合成空间的记忆并关闭进程。 */
      async (send: Request): Promise<void> => { await send("memory/reset", {}); },
    );
    await session(root, "store",
      /** 冷启动并保持显式工具可用，确认新线程查不到预订备注。 */
      async (send: Request): Promise<string> => search(send, false),
    );
    await memoryHome(root, "store", false);
    await session(root, "store",
      /** 禁用后不再调用工具，单纯恢复历史即可把旧回执带到模型端。 */
      async (send: Request): Promise<void> => {
        await send("thread/resume", { threadId: reader, excludeTurns: true });
        const before = inputs.length;
        await send("turn/start", turn(reader, "接着说。"));
        expect(inputs).toHaveLength(before + 1);
        expect(matches(inputs[before])).toContainEqual({ content: expect.stringContaining(marker) });
      },
    );
  }, 30000,
);
