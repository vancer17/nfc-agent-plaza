// @vitest-environment node
/**
 * B1 执行协议回归。内存管道验证反向权限和事件归属。指定固定原生程序后，
 * 在真实隔离进程内连接本机合成 Responses 服务，不读取业务资料或真实模型密钥。
 */
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { respond } from "../../test/b1-responses";
import { runAppServer } from "./app-server";
import { runTurn, type AppServerTurn } from "./app-server-protocol";

/** 生成一个合成回合，所有外部回调只记录发生顺序和约定的业务字段。 */
function turnOptions(controller: AbortController, trace: string[]): AppServerTurn {
  return {
    model: "qwen3.5-plus", instructions: "只核对本轮数据。", prompt: "本期有多少笔预约？", signal: controller.signal,
    tools: [{ name: "get_records", description: "读取预约数", inputSchema: { type: "object", properties: {} } }],
    /** 用异步登记验证代理必须等待工作台确认。 */
    async started(threadId: string, turnId: string): Promise<void> {
      if (!threadId || !turnId) throw new Error("回合标识缺失");
      await delay(10);
      trace.push("登记");
    },
    /** 只记录应用可见正文，便于发现中间消息泄漏。 */
    async delta(text: string): Promise<void> { trace.push("正文 " + text); },
    /** 核对受控工具名称、调用标识和参数，生成单条合成经营回执。 */
    async call(callId: string, name: string, args: unknown): Promise<{ success: boolean; text: string }> {
      trace.push([callId, name, JSON.stringify(args)].join(" "));
      return { success: true, text: "预约17笔" };
    },
    /** 记录临时线程的累计输入与输出。 */
    async usage(input: number, output: number): Promise<void> { trace.push("用量 " + input + "/" + output); },
  };
}

/** 通过成对内存管道重放单个固定版本回合，产出实际写出的协议行和最终结果。 */
function replay(events: object[], trace: string[], beforeStart: object[] = []): { input: PassThrough; result: Promise<string> } {
  const input = new PassThrough(), output = new PassThrough();
  const messages = [
    { id: 1, result: { userAgent: "plaza/0.180.0 (Linux)" } },
    { id: 2, result: {
      isolatedDynamicTools: true, model: "qwen3.5-plus", modelProvider: "plaza",
      thread: { id: "t", ephemeral: true, environments: [] }, approvalPolicy: "never",
      sandbox: { type: "readOnly", networkAccess: false },
    } },
    ...beforeStart,
    { id: 3, result: { turn: { id: "r", status: "inProgress" } } },
    ...events,
  ];
  const result = runTurn(turnOptions(new AbortController(), trace), input, output,
    /** 记录首个模型请求允许发送的位置。 */
    (): void => { trace.push("放行"); },
  );
  for (const event of messages) output.write(JSON.stringify(event) + "\n");
  output.end();
  return { input, result };
}

it.each([
  ["t", "r", "userMessage", true],
  ["other", "r", "userMessage", false],
  ["t", "other", "userMessage", false],
  ["t", "r", "agentMessage", false],
] as const)("先收到 %s / %s 的 %s 通知后再收到回合回执",
  /** 原生进程可以先通知用户消息，放行代理前必须等正式回执核实归属。 */
  async (threadId: string, turnId: string, type: string, allowed: boolean): Promise<void> => {
    const trace: string[] = [];
    const { result } = replay([{ method: "turn/completed", params: { threadId: "t", turn: {
      id: "r", status: "completed", items: [{ type: "agentMessage", id: "a", text: "完成" }],
    } } }], trace, [{ method: "item/started", params: { threadId, turnId, item: { type, id: "early" } } }]);
    if (allowed) {
      await expect(result).resolves.toBe("完成");
      expect(trace).toEqual(["登记", "放行"]);
    } else {
      await expect(result).rejects.toThrow("不属于当前回合");
      expect(trace).toEqual([]);
    }
  },
);

it.each([null, undefined])("工具续答阶段为 %s 时，只在成功终态交付完整答复",
  /** 重放无阶段的工具续答。中间草稿、内部推理和工具回执不得作为正文转发。 */
  async (phase: null | undefined): Promise<void> => {
    const trace: string[] = [], scope = { threadId: "t", turnId: "r" };
    const draft = { type: "agentMessage", id: "a", phase: null, text: "还在核对" };
    const answer = { type: "agentMessage", id: "c", phase, text: "本期预约17笔。" };
    const { result } = replay([
      { method: "item/started", params: { ...scope, item: { type: draft.type, id: draft.id, phase: draft.phase } } },
      { method: "item/agentMessage/delta", params: { ...scope, itemId: draft.id, delta: draft.text } },
      { method: "item/reasoning/textDelta", params: { ...scope, itemId: "b", delta: "内部推理" } },
      { id: 10, method: "item/tool/call", params: { ...scope, tool: "get_records", namespace: null, callId: "q", arguments: {} } },
      { method: "item/started", params: { ...scope, item: { type: answer.type, id: answer.id, phase } } },
      { method: "item/agentMessage/delta", params: { ...scope, itemId: answer.id, delta: answer.text } },
      { method: "turn/completed", params: { threadId: "t", turn: {
        id: "r", status: "completed", items: phase === undefined ? [answer] : [draft, { type: "dynamicToolCall", id: "q" }, answer],
      } } },
    ], trace);
    await expect(result).resolves.toBe(answer.text);
    expect(trace).toEqual(["登记", "放行", "q get_records {}"]);
  },
);

it.each([
  ["命令审批", "item/commandExecution/requestApproval", "r", "get_records"],
  ["越权工具", "item/tool/call", "r", "unlisted"],
  ["其他回合", "item/tool/call", "other", "get_records"],
])("在执行前明确拒绝%s，反向请求序号为零也必须应答",
  /** 通过双向协议核实拒绝回执及业务工具的零调用。 */
  async (_case: string, method: string, turnId: string, tool: string): Promise<void> => {
    const trace: string[] = [];
    const { result, input } = replay([
      { id: 0, method, params: { threadId: "t", turnId, tool, namespace: null, callId: "x", arguments: {} } },
    ], trace);
    await expect(result).rejects.toThrow("未授权");
    expect(String(input.read())).toContain('"id":0,"error":{"code":-32601');
    expect(trace).toEqual(["登记", "放行"]);
  },
);

it.each([
  ["failed", "t", "r"],
  ["interrupted", "t", "r"],
  ["completed", "other", "r"],
  ["completed", "t", "other"],
])("拒绝未成功或不属于当前线程与回合的终态 · %s / %s / %s",
  /** 即便摘要包含完整文本，也必须先核对原生状态和归属。 */
  async (status: string, threadId: string, id: string): Promise<void> => {
    const { result } = replay([{ method: "turn/completed", params: { threadId, turn: {
      id, status, items: [{ type: "agentMessage", id: "a", text: "不能归档" }],
    } } }], []);
    await expect(result).rejects.toThrow("未成功完成");
  },
);

const binary = process.env.B1_CODEX_BINARY;
it.skipIf(!binary).each(["完成", "登记失败", "工具取消", "模型取消", "重定向"])("隔离进程连接合成 Responses · %s",
  /** 用真实子进程核对出站内容、工具往返、取消或失败后没有新请求，临时套接字随运行销毁。 */
  async (scenario: string): Promise<void> => {
    if (!binary) throw new Error("未指定固定版本执行程序");
    const trace: string[] = [], requests: string[] = [];
    const controller = new AbortController(), turn = turnOptions(controller, trace);
    const dir = await mkdtemp(join(tmpdir(), "b1-sandbox-"));
    vi.stubEnv("TMPDIR", dir);
    const server = createServer(
      /** 收集只在本机生成的请求并按当前用例返回相应的事件流。 */
      (request: IncomingMessage, response: ServerResponse): void => {
        let body = "";
        request.setEncoding("utf8");
        request.on("data",
          /** 拼接合成请求以核对仅包含本次授权的工具与内容。 */
          (chunk: string): void => { body += chunk; },
        );
        request.on("end",
          /** 在登记成功后模拟目标提供方，验证请求及转发边界。 */
          (): void => {
            trace.push("请求");
            requests.push(body);
            if (request.url !== "/v1/responses" || request.headers.authorization !== "Bearer test-token") {
              response.writeHead(401).end();
            } else if (scenario === "模型取消") {
              response.writeHead(200, { "Content-Type": "text/event-stream" });
              response.flushHeaders();
              controller.abort();
            } else if (scenario === "重定向") {
              response.writeHead(307, { Location: "/elsewhere" }).end();
            } else respond(response, requests.length === 1);
          },
        );
      },
    );
    try {
      await once(server.listen(0, "127.0.0.1"), "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("本机合成服务未启动");
      if (scenario === "登记失败") {
        /** 模拟回合派发检查点失去租约，确保尚未向模型发送请求。 */
        turn.started = async (): Promise<void> => { await delay(30); throw new Error("失租"); };
      }
      if (scenario === "工具取消") {
        /** 模拟业务追问结束本次运行，阻止下一次模型调用。 */
        turn.call = async (): Promise<{ success: boolean; text: string }> => {
          controller.abort();
          return { success: true, text: "等待追问" };
        };
      }
      const result = runAppServer({ ...turn, binary, apiKey: "test-token", baseUrl: "http://127.0.0.1:" + address.port + "/v1" });
      if (scenario === "完成") {
        await expect(result).resolves.toBe("本期预约17笔。");
        expect(requests).toHaveLength(2);
        expect(JSON.parse(requests[0])).toMatchObject({ model: turn.model, tools: [{ type: "function", name: "get_records" }] });
        expect(requests[0]).not.toMatch(/test-token|client_metadata|CODEX_HOME|provider\.sock/);
        expect(requests[1]).toContain("预约17笔");
        expect(trace).toEqual(["登记", "请求", "c get_records {}", "用量 10/5", "请求", "正文 本期预约17笔。", "用量 20/10"]);
      } else if (scenario === "登记失败") {
        await expect(result).rejects.toThrow("失租");
        expect(requests).toHaveLength(0);
      } else {
        if (scenario === "重定向") await expect(result).rejects.toThrow();
        else await expect(result).rejects.toMatchObject({ name: "AbortError" });
        expect(requests).toHaveLength(1);
      }
      expect(await readdir(dir)).toEqual([]);
    } finally {
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  },
  15000,
);
