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
import { executionLimits } from "../../domain/b1/execution";
import { respond } from "../../test/b1-responses";
import { ImageInputError, providerBody, responseFrames, runAppServer, type AppServerOptions } from "./app-server";
import { baseInstructions, MissingAnswerError, runTurn, type AppServerTurn } from "./app-server-protocol";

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

/** 构造归属于当前回合的原生消息完成事件，允许负例覆盖线程和回合。 */
function complete(item: object, threadId: string = "t", turnId: string = "r"): object {
  return { method: "item/completed", params: { threadId, turnId, item } };
}

/** 按原生摘要视图重放成功终态，摘要通常只含最后一个消息编号。 */
function terminal(...items: object[]): object {
  return { method: "turn/completed", params: { threadId: "t", turn: { id: "r", status: "completed", items } } };
}

it.each([null, "final_answer"])("完整消息跨工具分段，终态只有末段 · %s",
  /** 只有确认属于助理答复的完整片段应进入最终正文。重复回执同编号去重，无阶段时保持静默。 */
  async (phase: string | null): Promise<void> => {
    const trace: string[] = [], scope = { threadId: "t", turnId: "r" };
    const first = { type: "agentMessage", id: "first", phase, text: "图 1 左红圆右蓝方，图 2 上绿三角下橙圆。" };
    const second = { ...first, id: "second", text: "图形如上，营业额 1736 元。" };
    const { result } = replay([
      complete({ ...first, id: "plan", phase: "commentary", text: "正在对照图片。" }),
      { method: "item/started", params: { ...scope, item: { ...first, text: "" } } },
      { method: "item/agentMessage/delta", params: { ...scope, itemId: first.id, delta: first.text } },
      complete(first), complete(first),
      complete({ type: "reasoning", id: "hidden", text: ["内部推理"] }),
      { id: 10, method: "item/tool/call", params: { ...scope, tool: "get_records", namespace: null, callId: "q", arguments: {} } },
      complete({ type: "dynamicToolCall", id: "q", text: "不能进入正文的工具回执" }),
      { method: "item/started", params: { ...scope, item: { ...second, text: "" } } },
      { method: "item/agentMessage/delta", params: { ...scope, itemId: second.id, delta: second.text } },
      complete(second), terminal(second, { type: "reasoning", id: "hidden" }),
    ], trace);
    await expect(result).resolves.toBe(first.text + "\n\n" + second.text);
    expect(trace).toEqual(phase ? ["登记", "放行", "正文 " + first.text, "q get_records {}", "正文 \n\n" + second.text]
      : ["登记", "放行", "q get_records {}"]);
  },
);

it("明确终答优先，排除缺阶段的草稿、已完成的过程说明和推理",
  /** 相同内容的不同编号保留原意，同一条完成消息从通知和终态到达只交付一次。 */
  async (): Promise<void> => {
    const one = { type: "agentMessage", id: "one", phase: "final_answer", text: "两天均为 17 笔。" };
    const two = { ...one, id: "two" };
    const { result } = replay([
      { method: "item/started", params: { threadId: "t", turnId: "r", item: { ...one, id: "draft", phase: null, text: "尚未定稿" } } },
      complete(one), complete(two), terminal(one, two, { ...one, id: "plan", phase: "commentary", text: "过程说明" }),
    ], []);
    await expect(result).resolves.toBe(one.text + "\n\n" + two.text);
  },
);

it.each([
  ["空摘要", [terminal()]],
  ["只有过程消息", [terminal({ type: "agentMessage", id: "p", phase: "commentary", text: "处理中" })]],
  ["阶段冲突", [complete({ type: "agentMessage", id: "a", phase: "commentary", text: "过程" }),
    terminal({ type: "agentMessage", id: "a", phase: "final_answer", text: "过程" })]],
  ["未分阶段的前文与明确终答混杂", [complete({ type: "agentMessage", id: "a", text: "图片观察" }),
    terminal({ type: "agentMessage", id: "b", phase: "final_answer", text: "末段" })]],
  ["明确终答后又有未分阶段的正文", [complete({ type: "agentMessage", id: "a", phase: "final_answer", text: "图片观察" }),
    terminal({ type: "agentMessage", id: "b", text: "末段" })]],
  ["未确认的多条摘要", [terminal({ type: "agentMessage", id: "a", text: "可能的草稿" },
    { type: "agentMessage", id: "b", text: "末段" })]],
  ["编号冲突", [complete({ type: "reasoning", id: "a", text: ["内部"] }),
    terminal({ type: "agentMessage", id: "a", text: "内部" })]],
  ["正文冲突", [complete({ type: "agentMessage", id: "a", text: "17" }),
    terminal({ type: "agentMessage", id: "a", text: "71" })]],
  ["增量无归属", [{ method: "item/agentMessage/delta", params: { threadId: "t", turnId: "r", itemId: "x", delta: "内部" } }]],
  ["未核准的终答", [{ method: "item/started", params: { threadId: "t", turnId: "r",
    item: { type: "agentMessage", id: "a", phase: "final_answer" } } },
    terminal({ type: "agentMessage", id: "b", phase: "final_answer", text: "末段" })]],
  ["只剩工具前消息", [complete({ type: "agentMessage", id: "a", text: "尚未完成" }),
    { id: 10, method: "item/tool/call", params: { threadId: "t", turnId: "r", tool: "get_records", namespace: null, callId: "q", arguments: {} } },
    terminal({ type: "agentMessage", id: "a", text: "尚未完成" })]],
] satisfies [string, object[]][])("正文缺失或边界不明时不提交成功 · %s",
  /** 不要求模型重发，不从其他正文、草稿、推理或工具内猜测最终答复。 */
  async (_case: string, events: object[]): Promise<void> => {
    const trace: string[] = [];
    await expect(replay(events, trace).result).rejects.toBeInstanceOf(MissingAnswerError);
    expect(trace.join(" ")).not.toContain("正文");
  },
);

it.each([["t", "other"], ["other", "r"]])("拒绝其他线程或回合的完成通知 · %s / %s",
  /** 完成通知与增量、终态使用同一回合的归属校验。 */
  async (threadId: string, turnId: string): Promise<void> => {
    await expect(replay([complete({ type: "agentMessage", id: "a", text: "跨轮" }, threadId, turnId)], []).result)
      .rejects.toThrow("不属于当前回合");
  },
);

it("本轮原生输入请求被立即拒绝，不代答、不转发且仍能接收最终诊断",
  /** 按同一回合连续重放反向请求和答案，确认拒绝交互不会关流。 */
  async (): Promise<void> => {
    const trace: string[] = [];
    const answer = { type: "agentMessage", id: "a", text: "先清理入口，记录绕行次数。" };
    const { result, input } = replay([
      { id: 0, method: "item/tool/requestUserInput", params: {
        threadId: "t", turnId: "r", itemId: "q", questions: [{ id: "category", question: "经营什么品类？" }],
      } },
      terminal(answer),
    ], trace);
    await expect(result).resolves.toBe(answer.text);
    const messages = String(input.read());
    expect(messages).toContain('"id":0,"error":{"code":-32601');
    expect(messages).not.toMatch(/经营什么品类|answers/);
    expect(trace).toEqual(["登记", "放行"]);
  },
);

it.each([
  ["命令审批", "item/commandExecution/requestApproval", "r", "get_records"],
  ["其他回合原生输入请求", "item/tool/requestUserInput", "other", "request_user_input"],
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

// 两个固定单像素图块，代理按授权内容逐字核对，不能仅凭格式或数量放行。
const black = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const white = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC";

/** 按固定版原生程序的实际出站格式重放候选图块和工具续答。 */
function packet(turn: AppServerTurn, images: string[], history: object[] = []): object {
  const content: object[] = [{ type: "input_text", text: turn.prompt }];
  for (const url of images) content.push({ type: "input_image", image_url: url, detail: "high" });
  const tool = turn.tools[0];
  return {
    model: turn.model, stream: true, store: false, tool_choice: "auto", parallel_tool_calls: true,
    tools: [{ type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false }],
    input: [
      { type: "message", role: "developer", content: [{ type: "input_text", text: baseInstructions }] },
      { type: "message", role: "developer", content: [{ type: "input_text", text: turn.instructions }] },
      { type: "message", role: "user", content }, ...history,
    ],
  };
}

it("派生页面必须来自已开放的通用计算，按真实图块计量并拒绝远程图片",
  /** 将已授权的工具结果和伪装回执送到同一代理边界，测试跨轮及同轮出站。 */
  (): void => {
    const turn = turnOptions(new AbortController(), []);
    turn.native = { root: tmpdir(), key: crypto.randomUUID() };
    turn.workspace = { input: "/input", work: "/work" };
    turn.tools = [];
    /** 压缩请求没有工具目录，此时仍须逐个核验历史画面。 */
    function compact(history: object[]): object {
      return { ...packet(turnOptions(new AbortController(), []), [], history), tools: [] };
    }
    const url = "data:image/jpeg;base64,/9j/2Q==";
    const call = { type: "function_call", call_id: "view1", name: "view_image", arguments: "{}" };
    const block = { type: "input_image", image_url: url, detail: "high" };
    const result = { type: "function_call_output", call_id: "view1", output: [block] };
    const body = providerBody(compact([call, result]), turn);
    expect(body.views).toEqual([{ callId: "view1", bytes: url.length }]);
    expect(body.imageBytes).toBe(url.length);
    for (const history of [
      [result], [{ ...call, name: "get_records" }, result],
      [call, { ...result, output: [{ ...block, image_url: "https://example.org/example.jpg" }] }],
    ]) {
      expect(
        /** 未经计算沙箱确认的图块在出站前被拒绝。 */
        (): unknown => providerBody(compact(history), turn),
      ).toThrow(ImageInputError);
    }
  },
);

it.each(["ask_clarification", "request_user_input"])("交互工具 %s 仅允许原生拒绝回执参与续答",
  /** 已禁用的工具不会执行。验证原生回执能正常续答，无法夹带用户答复、错配编号或重放。 */
  (name: string): void => {
    const turn = turnOptions(new AbortController(), []);
    const first = providerBody(packet(turn, []), turn);
    const call = { type: "function_call", name, call_id: "q", arguments: "{}" };
    const receipt = { type: "function_call_output", call_id: "q", output: "unsupported call: " + name };
    const followUp = packet(turn, [], [call, receipt]);
    const second = providerBody(followUp, turn, first.completed);
    expect(JSON.parse(second.body).input.slice(-2)).toEqual([call, receipt]);
    expect(
      /** 已回传失败回执不能作为新一轮调用再次发送。 */
      (): unknown => providerBody(followUp, turn, second.completed),
    ).toThrow("上下文无法核实");
    for (const history of [
      [call], [receipt], [call, { ...receipt, call_id: "other" }],
      [call, { ...receipt, output: "经营者确认了退款口径" }],
      [call, { ...receipt, output: receipt.output + "\n附带答复" }],
      [{ ...call, name: "" }, receipt],
      [{ ...call, name: "unlisted" }, { ...receipt, output: "unsupported call: unlisted" }],
    ]) {
      expect(
        /** 仅接受本轮编号配对的两种固定失败，其他缺失或伪造的回执在出站前拦截。 */
        (): unknown => providerBody(packet(turn, [], history), turn, first.completed),
      ).toThrow();
    }
  },
);

it("工具前的助手正文可带空标注和概率列表，续答只转发正文",
  /** 重放没有实际发送图块的门店查询，兼容范围仅限助手正文上的两个空数组。 */
  (): void => {
    const turn = turnOptions(new AbortController(), []);
    const first = providerBody(packet(turn, []), turn);
    const text = { type: "output_text", text: "我先核对一下经营记录。" };
    const message = { type: "message", role: "assistant", status: "completed" };
    const call = { type: "function_call", name: "get_records", call_id: "c", arguments: "{}" };
    const receipt = { type: "function_call_output", call_id: "c", output: "预约17笔" };
    /** 使用相同问答与完整回执，单独改变正文元数据。 */
    function followUp(metadata: object): object {
      return packet(turn, [], [{ ...message, content: [{ ...text, ...metadata }] }, call, receipt]);
    }
    for (const metadata of [{}, { annotations: [] }, { logprobs: [] }, { annotations: [], logprobs: [] }]) {
      const next = providerBody(followUp(metadata), turn, first.completed);
      expect(JSON.parse(next.body).input.slice(3)).toEqual([{ ...message, content: [text] }, call, receipt]);
      expect(next.bodyBytes).toBe(Buffer.byteLength(next.body));
    }
    for (const metadata of [
      { annotations: [{ type: "input_image", image_url: black }] }, { logprobs: [0] },
      { annotations: {} }, { logprobs: null }, { annotations: [], extra: [] },
    ]) {
      expect(
        /** 非空、错误类型和未知字段必须在出站前拒绝，不能直接丢弃。 */
        (): unknown => providerBody(followUp(metadata), turn, first.completed),
      ).toThrow("上下文无法核实");
    }
  },
);

it("逐包核对图块数量、顺序、内容和类型，不允许在其他位置补图或夹带额外调用",
  /** 即便是受信模板内的本轮工具，也不能以回执、过程消息或额外用户消息补入图片。 */
  (): void => {
    const images = [black, white];
    const turn = { ...turnOptions(new AbortController(), []), images };
    const call = { type: "function_call", name: "get_records", call_id: "c", arguments: "{}" };
    const receipt = { type: "function_call_output", call_id: "c", output: "预约17笔" };
    const injected = { type: "input_image", image_url: black, detail: "high" };
    const followUp = packet(turn, images, [{ ...call, status: "completed" }, receipt]);
    const first = providerBody(packet(turn, images), turn);
    const second = providerBody(followUp, turn, first.completed);
    expect(second.body).toContain("预约17笔");
    expect(
      /** 历史包重放没有新增回执，不能仅靠换出站序号再次发送。 */
      (): unknown => providerBody(followUp, turn, second.completed),
    ).toThrow();
    const replaced = packet(turn, images, [
      { ...call, call_id: "d" }, { ...receipt, call_id: "d" }, { ...call, call_id: "e" }, { ...receipt, call_id: "e" },
    ]);
    expect(
      /** 即使回执数量更多，也必须保留先前已授权的工具调用。 */
      (): unknown => providerBody(replaced, turn, second.completed),
    ).toThrow();
    const next = [{ ...call, call_id: "next" }, { ...receipt, call_id: "next" }];
    const compact = packet(turn, images, [call, receipt, ...next]);
    expect(providerBody(compact, turn, second.completed).completed.size).toBe(2);
    expect(
      /** 压缩或改写不能以相同编号替换过往的真实回执。 */
      (): unknown => providerBody(packet(turn, images, [call, { ...receipt, output: "其他结果" }, ...next]), turn, second.completed),
    ).toThrow("上下文无法核实");
    for (const candidate of [[white, black], [black], [], [black, white, black], [black, black], [black, "https://example.org/2.jpg"]]) {
      for (const previous of [undefined, first.completed]) {
        const raw = packet(turn, candidate, previous ? [call, receipt] : []);
        expect(
          /** 首包和续包都必须与同一有序图块清单匹配。 */
          (): unknown => providerBody(raw, turn, previous),
        ).toThrow(ImageInputError);
      }
    }
    for (const history of [
      [call, { ...receipt, output: [injected] }],
      [call, receipt, { type: "message", role: "assistant", content: [injected] }],
      [call, receipt, { type: "message", role: "user", content: [injected] }],
      [call, receipt, { type: "reasoning", summary: [], content: [injected] }],
      [{ ...call, name: "unlisted" }, receipt], [{ ...call, status: "in_progress" }, receipt],
      [receipt, call], [call], [call, receipt, receipt],
    ]) {
      expect(
        /** 代理只接受已授权且对应同一编号的调用和纯文本回执。 */
        (): unknown => providerBody(packet(turn, images, history), turn, first.completed),
      ).toThrow();
    }
    expect(
      /** 无图授权时拒绝任意图块。 */
      (): unknown => providerBody(packet(turn, images), { ...turn, images: [] }),
    ).toThrow();
    const remote = { ...turn, images: ["https://example.org/2.jpg"] };
    expect(
      /** 即使错误地给定远程地址作为授权清单，也不得让提供方发起任意下载。 */
      (): unknown => providerBody(packet(remote, remote.images), remote),
    ).toThrow();
  },
);

it("整包和图块分别按 UTF-8 字节计量，大图不能为文字或工具回执扩容",
  /** 用超过原无图上限的图像验证独立预算，中文文本的字节数应与字符长度区别计算。 */
  async (): Promise<void> => {
    const images = ["data:image/jpeg;base64," + "A".repeat(executionLimits.requestBytes)];
    const turn = { ...turnOptions(new AbortController(), []), images };
    const result = providerBody(packet(turn, images), turn);
    expect(result.imageBytes).toBe(Buffer.byteLength(images[0]));
    expect(result.bodyBytes).toBe(Buffer.byteLength(result.body));
    expect(result.bodyBytes).toBeGreaterThan(executionLimits.requestBytes);
    const big = { ...turn, prompt: "图".repeat(executionLimits.requestBytes / 2) };
    expect(
      /** 图片预算不能用于容纳额外的文字。 */
      (): unknown => providerBody(packet(big, images), big),
    ).toThrow("大小上限");
    const oversized = { ...turn, images: ["data:image/jpeg;base64," + "A".repeat(executionLimits.imageBytes)] };
    expect(
      /** 图像数据网址的前缀也占用图像预算。 */
      (): unknown => providerBody(packet(oversized, oversized.images), oversized),
    ).toThrow(ImageInputError);
    await expect(runAppServer({
      ...oversized, binary: "/不存在的测试程序", baseUrl: "http://127.0.0.1", apiKey: "offline",
      /** 超量图像必须在启动原生程序之前拒绝。 */
      async beforeSend(): Promise<void> { throw new Error("不应发起请求"); },
      /** 启动前失败不能产生送达登记。 */
      async received(): Promise<void> { throw new Error("不应确认送达"); },
      /** 未送达不能产生结算。 */
      async settled(): Promise<void> { throw new Error("不应结算"); },
    })).rejects.toBeInstanceOf(ImageInputError);
  },
);

it.each(["final_answer", null])("超长正文不能截取为成功答复 · %s",
  /** 明确阶段的累计流式正文和无阶段终态都受同一交付上限保护。 */
  async (phase: string | null): Promise<void> => {
    const trace: string[] = [], scope = { threadId: "t", turnId: "r" };
    const item = { type: "agentMessage", id: "a", phase };
    const text = "图".repeat(executionLimits.answerChars + 1);
    const { result } = replay([
      { method: "item/started", params: { ...scope, item } },
      { method: "item/agentMessage/delta", params: { ...scope, itemId: item.id, delta: text } },
      terminal({ ...item, text }),
    ], trace);
    await expect(result).rejects.toMatchObject({ reason: "payload_too_large" });
    expect(trace).toEqual(["登记", "放行"]);
  },
);

/** 指定网络分片，覆盖帧边界、UTF-8 字符跨包及半包断流。 */
function upstream(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    /** 只发送测试指定的原始字节，结束时不自动补齐分隔符。 */
    start(controller: ReadableStreamDefaultController<Uint8Array>): void {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

it.each([true, false])("收到完整终帧时仅结算单次实际用量 · 提供方报告用量 %s",
  /** 含中文和伪造用量的正文按原文透传。注释不会触发结算，终帧交付前必须结算完成。 */
  async (known: boolean): Promise<void> => {
    const trace: string[] = [];
    const comment = ": keep-alive\r\n\r\n";
    const delta = 'data: {"type":"response.output_text.delta","delta":"图","usage":{"input_tokens":999}}\r\n\r\n';
    const usage = known ? { input_tokens: 12, output_tokens: 8 } : undefined;
    const complete = 'data: {"type":"response.completed",\r\ndata: "response":' +
      JSON.stringify({ id: "r", status: "completed", usage }) + "}\r\n\r\n";
    const bytes = Buffer.from(comment + delta + complete);
    const split = bytes.indexOf("图") + 1;
    const body = upstream(bytes.subarray(0, split), bytes.subarray(split, -2), bytes.subarray(-2));
    const frames = responseFrames(body, 19,
      /** 缺少计量时仅允许记录响应字节，不得以零或原生累计值替代。 */
      async (packet: Parameters<AppServerOptions["settled"]>[0]): Promise<void> => {
        await delay(1);
        expect(packet).toEqual({ sequence: 19, responseBytes: bytes.length, input: usage?.input_tokens, output: usage?.output_tokens });
        trace.push("已结算");
      }, new AbortController().signal,
    );
    for await (const frame of frames) trace.push(frame);
    expect(trace).toEqual([comment, delta, "已结算", complete]);
  },
);

it.each(["半包", "异常终态", "错包", "超量", "输出耗尽"])("不可信或超限的事件流不能交付成功终帧 · %s",
  /** 只有提供方明确确认的未完成响应可以核算实际用量，其他中断保留未知。 */
  async (scenario: string): Promise<void> => {
    let settled = 0;
    const start = 'data: {"type":"response.created","response":{"id":"r","status":"in_progress"}}\n\n';
    const limited = scenario === "输出耗尽";
    const terminal = JSON.stringify({
      type: limited ? "response.incomplete" : "response.completed",
      response: {
        id: scenario === "错包" ? "other" : "r",
        status: limited ? "incomplete" : scenario === "异常终态" ? "failed" : "completed",
        incomplete_details: limited ? { reason: "max_output_tokens" } : null,
        usage: { input_tokens: 10, output_tokens: 3 },
      },
    });
    const end = scenario === "超量" ? Buffer.alloc(executionLimits.responseBytes) :
      Buffer.from("data: " + terminal + (scenario === "半包" ? "\n" : "\n\n"));
    const frames = responseFrames(upstream(Buffer.from(start), end), 1,
      /** 只记录成功解析的独立终态，不依赖原生回合成功。 */
      async (): Promise<void> => { settled++; }, new AbortController().signal,
    );
    expect(await frames.next()).toEqual({ done: false, value: start });
    await expect(frames.next()).rejects.toMatchObject({
      reason: limited || scenario === "超量" ? "payload_too_large" : "upstream_interrupted",
    });
    expect(settled).toBe(limited ? 1 : 0);
  },
);

const binary = process.env.B1_CODEX_BINARY;
it.skipIf(!binary).each([
  "完成", "登记失败", "工具取消", "模型取消", "重定向", "双图续答", "无阶段双图分段", "图像解码失败", "发送前撤权", "确认前撤权",
  "长任务完成", "长任务停止", "长任务预算拒绝", "断流", "上游超时",
])("隔离进程连接合成 Responses · %s",
  /** 用真实子进程核对出站内容、工具往返、取消或失败后没有新请求，临时套接字随运行销毁。 */
  async (scenario: string): Promise<void> => {
    if (!binary) throw new Error("未指定固定版本执行程序");
    const trace: string[] = [], requests: string[] = [];
    const long = ["长任务完成", "长任务停止", "长任务预算拒绝"].includes(scenario);
    let attempts = 0, settlements = 0;
    const observation = "图一为黑色，图二为白色。";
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
            } else if (scenario === "上游超时") {
              response.writeHead(504).end();
            } else if (scenario === "断流") {
              respond(response, true, "get_records", {}, undefined, "c", "dropBeforeCall");
            } else if (long) {
              respond(response, requests.length <= 15, "get_records", {}, "长任务完成", "c" + requests.length);
            } else if (scenario === "无阶段双图分段") {
              respond(response, requests.length === 1, "get_records", {}, "图形如上，本期预约17笔。", "c", "complete", observation);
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
        /** 模拟经营者在工具返回时中断本次运行，阻止下一次模型调用。 */
        turn.call = async (): Promise<{ success: boolean; text: string }> => {
          controller.abort();
          return { success: true, text: "预约17笔" };
        };
      }
      const options: AppServerOptions = {
        ...turn, binary, apiKey: "test-token", baseUrl: "http://127.0.0.1:" + address.port + "/v1",
        /** 无图请求同样必须按实际出站次序获得批准。 */
        async beforeSend(packet: { sequence: number; imageBytes: number }): Promise<void> {
          attempts++;
          expect(packet).toMatchObject({ sequence: requests.length + 1, imageBytes: 0 });
          if (scenario === "长任务预算拒绝" && packet.sequence === 15) throw new Error("预算不足");
        },
        /** 模拟提供方已受理请求、用量尚未确认时用户主动停止。 */
        async received(sequence: number): Promise<void> {
          expect(sequence).toBe(requests.length);
          if (scenario === "长任务停止" && sequence === 15) controller.abort();
        },
        /** 上游回传的是本包用量，不能使用原生累计值结算。 */
        async settled(packet: Parameters<AppServerOptions["settled"]>[0]): Promise<void> {
          expect(packet).toMatchObject({ sequence: requests.length, input: 10, output: 5 });
          expect(packet.responseBytes).toBeGreaterThan(0);
          settlements++;
        },
      };
      const bytes: number[] = [];
      if (["双图续答", "无阶段双图分段", "图像解码失败", "发送前撤权", "确认前撤权"].includes(scenario)) {
        options.images = [black, scenario === "图像解码失败" ? "data:image/png;base64,AAAA" : white];
        options.beforeSend =
          /** 每包授权只使用代理核准后的真实字节量，模拟续答前撤权。 */
          async (packet: { sequence: number; imageBytes: number; bodyBytes: number }): Promise<void> => {
            if (packet.imageBytes !== Buffer.byteLength(black + white)) throw new Error("图像计量不匹配");
            trace.push("发送 " + packet.sequence);
            if (scenario === "发送前撤权" && packet.sequence === 2) throw new Error("发送前撤权");
            bytes.push(packet.bodyBytes);
          };
        options.received =
          /** 提供方已收到请求，仍须复核送达结果能否发布到原生进程。 */
          async (sequence: number): Promise<void> => {
            trace.push("收到 " + sequence);
            if (scenario === "确认前撤权") throw new Error("确认前撤权");
          };
      }
      const result = runAppServer(options);
      if (options.images) {
        if (scenario === "图像解码失败") {
          await expect(result).rejects.toBeInstanceOf(ImageInputError);
          expect(requests).toEqual([]);
          expect(trace.join(" ")).not.toMatch(/发送|收到|正文/);
        } else if (scenario === "无阶段双图分段") {
          await expect(result).resolves.toBe(observation + "\n\n图形如上，本期预约17笔。");
          expect(requests).toHaveLength(2);
          expect(JSON.parse(requests[1]).input[3].content).toEqual([{ type: "output_text", text: observation }]);
          expect(trace.join(" ")).not.toContain("正文");
        } else if (scenario === "双图续答") {
          await expect(result).resolves.toBe("本期预约17笔。");
          expect(trace).toEqual(["登记", "发送 1", "请求", "收到 1", "c get_records {}", "用量 10/5",
            "发送 2", "请求", "收到 2", "正文 本期预约17笔。", "用量 20/10"]);
        } else {
          await expect(result).rejects.toThrow(scenario);
          expect(requests).toHaveLength(1);
          expect(trace.at(-1)).toBe(scenario === "发送前撤权" ? "发送 2" : "收到 1");
        }
        for (const [index, body] of requests.entries()) {
          expect(bytes[index]).toBe(Buffer.byteLength(body));
          expect(JSON.parse(body).input[2].content).toEqual([
            { type: "input_text", text: turn.prompt },
            { type: "input_image", image_url: black, detail: "high" },
            { type: "input_image", image_url: white, detail: "high" },
          ]);
        }
      } else if (long) {
        if (scenario === "长任务完成") {
          await expect(result).resolves.toBe("长任务完成");
          expect([attempts, requests.length, settlements]).toEqual([16, 16, 16]);
          expect(trace).toContain("c15 get_records {}");
          expect(trace.at(-1)).toBe("用量 160/80");
        } else {
          if (scenario === "长任务停止") await expect(result).rejects.toMatchObject({ name: "AbortError" });
          else await expect(result).rejects.toThrow("预算不足");
          expect([attempts, requests.length, settlements]).toEqual([15, scenario === "长任务停止" ? 15 : 14, 14]);
          expect(trace).not.toContain("c15 get_records {}");
        }
        for (const body of requests) expect(JSON.parse(body).max_output_tokens).toBe(executionLimits.maxOutputTokens);
      } else if (scenario === "断流" || scenario === "上游超时") {
        await expect(result).rejects.toMatchObject({ reason: scenario === "断流" ? "upstream_interrupted" : "upstream_timeout" });
        expect([attempts, requests.length, settlements]).toEqual([1, 1, 0]);
      } else if (scenario === "完成") {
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

it.skipIf(!binary)("持久线程跨进程恢复历史和工具，拒绝原生命令并隔离其他会话",
  /** 真实沙箱连续重启，合成上游核对出站目录及历史。最后故意返回未授权工具。 */
  async (): Promise<void> => {
    if (!binary) throw new Error("未指定固定版本执行程序");
    const root = await mkdtemp(join(tmpdir(), "b1-native-"));
    const packets: string[] = [], ids: string[] = [];
    const server = createServer(
      /** 只在第一轮触发业务工具，第二轮检查原生历史是否跨进程保留。 */
      async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
        let body = "";
        request.setEncoding("utf8");
        for await (const chunk of request) body += chunk;
        packets.push(body);
        // 第八包由升级前的只读线程在恢复计算权限后发出。
        if (packets.length === 8) {
          respond(response, true, "exec_command", { cmd: "python3 -I -c 'print(67*91)'" }, "", "verify");
          return;
        }
        // 第三包回报超过原生阈值的用量，下一轮先触发无工具的压缩请求。
        const denied = packets.length === 7;
        respond(response, packets.length === 1 || denied, denied ? "exec_command" : "get_records", {},
          packets.length === 4 ? "压缩后的约定725" : "本期预约17笔。", "c", "complete", undefined, packets.length === 3 ? 46900 : 10);
      },
    );
    try {
      await once(server.listen(0, "127.0.0.1"), "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("本机合成服务未启动");
      const options: AppServerOptions = {
        ...turnOptions(new AbortController(), []), binary, apiKey: "test-token", baseUrl: "http://127.0.0.1:" + address.port + "/v1",
        /** 按轮保留实际线程号。 */
        async started(id: string): Promise<void> { ids.push(id); },
        /** 合成服务只记录出站顺序。 */
        async beforeSend(): Promise<void> { expect(ids.length).toBeGreaterThan(0); },
        /** 合成请求无需持久化。 */
        async received(): Promise<void> { expect(packets.length).toBeGreaterThan(0); },
        /** 仅确认提供方终帧。 */
        async settled(): Promise<void> { expect(packets.length).toBeGreaterThan(0); },
      };
      const key = crypto.randomUUID();
      options.tools.push({ name: "open_workspace_file", description: "只读资料", inputSchema: { type: "object", properties: {} } },
        { name: "get_store_overview", description: "门店概览", inputSchema: { type: "object", properties: {} } });
      await runAppServer({ ...options, prompt: "仅本会话可见的约定725", native: { root, key } });
      expect(packets[0]).not.toContain("propose_operating_note");
      options.tools.push({ name: "propose_operating_note", description: "笔记提案", inputSchema: { type: "object", properties: {} } });
      const second = crypto.randomUUID();
      await runAppServer({ ...options, native: { root, key: second, resume: { key, threadId: ids[0] } } });
      expect(ids[1]).toBe(ids[0]);
      expect(packets[2]).toContain("仅本会话可见的约定725");
      expect(packets[2]).toContain("预约17笔");
      expect(JSON.parse(packets[2]).tools).toEqual([
        expect.objectContaining({ name: "get_records" }), expect.objectContaining({ name: "open_workspace_file" }),
        expect.objectContaining({ name: "get_store_overview" }),
        expect.objectContaining({ name: "propose_operating_note", description: "笔记提案" }),
      ]);
      await runAppServer({ ...options, native: { root, key: crypto.randomUUID(), resume: { key: second, threadId: ids[1] } } });
      expect(ids[2]).toBe(ids[0]);
      expect(JSON.parse(packets[3]).tools).toEqual([]);
      expect(packets[4]).toContain("压缩后的约定725");
      await runAppServer({ ...options, native: { root, key: crypto.randomUUID() } });
      expect(ids[3]).not.toBe(ids[1]);
      expect(packets[5]).not.toMatch(/约定725|预约17笔/);
      await expect(runAppServer({ ...options, native: { root, key: crypto.randomUUID() } }))
        .rejects.toMatchObject({ reason: "context_changed" });
      // 升级前保存的只读线程应在显式选用新权限配置后自然接续。旧目录不直接作为工作目录。
      const workspace = { input: await mkdtemp(join(root, "input-")), work: await mkdtemp(join(root, "work-")) };
      await runAppServer({ ...options, workspace, native: {
        root, key: crypto.randomUUID(), resume: { key, threadId: ids[0] },
      } });
      expect(ids.at(-1)).toBe(ids[1]);
      expect(packets.at(-1)).toContain("6097");
    } finally {
      await server[Symbol.asyncDispose]();
      await rm(root, { force: true, recursive: true });
    }
  }, 30000,
);
