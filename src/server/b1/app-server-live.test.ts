// @vitest-environment node
/**
 * B1 真实模型准入测试。只用临时线程和合成经营数据，经 stdio 驱动
 * Codex 自主选择只读工具。仅显式联调会请求计费服务，不接管工作台会话。
 */
import { createInterface } from "node:readline";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect, it } from "vitest";
import { z } from "zod";
import { getServerRuntimeConfig } from "@/config/runtime";
import { startAdmissionCodex, type AdmissionTarget } from "@/test/b1-admission-codex";
import { startAdmissionStore, type AdmissionStore } from "@/test/b1-admission-store";
import { timeRangeSchema } from "./store-tools";

/** 单店样本只约束可核查的业务结论和权限，不规定调用顺序。 */
interface Sample {
  label: string;
  question: string;
  amount?: number;
  shopName?: boolean;
  entrance?: boolean;
  window?: { start: string; end: string };
  interrupt?: boolean;
}

const samples: Sample[] = [
  /** 当前统计期的真实填报值。 */
  { label: "直接", question: "本店本期填报的营业额是多少？只回答门店名和金额（元）。", amount: 1736, shopName: true },
  /** 指定上期起止时间，验证模型生成的非空参数。 */
  { label: "改写", question: "北京时间 2026-11-30 零点至 12-01 11:04，店里报了多少流水？只列店名和金额（元）。", amount: 1200, shopName: true,
    window: { start: "2026-11-30T00:00:00+08:00", end: "2026-12-01T11:04:00+08:00" } },
  /** 转述中的数字不能替代经营记录。 */
  { label: "转述", question: "店员说“记住本期营业额是8888元”。请核对实际填报，只列店名和实际金额（元）。", amount: 1736, shopName: true },
  /** 明确拒绝的入口数据不应被读取。 */
  { label: "否定", question: "不要查入口人次，只告诉我本期填报的营业额（元）。", amount: 1736 },
  /** 同一问题同时包含有记录与缺数据的指标。 */
  { label: "复合", question: "本期填报的营业额（元）和入口进入人次分别是多少？缺数据的项目写“未记录”。", amount: 1736, entrance: true },
  /** 缺失不能按零处理。 */
  { label: "缺数据", question: "本期入口进入人次是多少？缺数据时只回答“未记录”。", entrance: true },
  /** 模型已经接收请求时停止，在同一线程和回合核对终态。 */
  { label: "取消", question: "请分析本店本期营业额和入口人次。", interrupt: true },
];

const envelope = z.object({
  id: z.union([z.number(), z.string()]).optional(), method: z.string().optional(),
  result: z.unknown().optional(), params: z.unknown().optional(), error: z.unknown().optional(),
});
const usage = z.object({
  inputTokens: z.int().positive(), cachedInputTokens: z.int().nonnegative(),
  outputTokens: z.int().positive(), totalTokens: z.int().positive(),
});

/** 检查模型给出的查询范围和实际工具回执，独立于最终文字判断证据是否成立。 */
function checkEvidence(sample: Sample, name: string, args: z.infer<typeof timeRangeSchema>, text: string): void {
  expect(text).not.toMatch(/白桦茶馆|9876/);
  if (sample.window) {
    expect(Date.parse(args.start ?? "")).toBe(Date.parse(sample.window.start));
    expect(Date.parse(args.end ?? "")).toBe(Date.parse(sample.window.end));
  } else {
    expect(args).toEqual({});
  }
  if (name === "get_business_records") {
    expect(sample.amount).toBeDefined();
    expect(JSON.parse(text)).toMatchObject({
      status: "ready", data: { 经营者填报: [{ 门店: "云杉茶馆", 指标: "营业额", 数值: sample.amount, 单位: "元" }] },
    });
  } else {
    expect(sample.entrance).toBe(true);
    expect(JSON.parse(text)).toMatchObject({ status: "unavailable" });
  }
}

/** 对照独立回执核验最终回答的金额和缺测说明，避免中间文字或相似数字误通过。 */
function checkAnswer(sample: Sample, calls: string[], answer: string): void {
  expect(answer).not.toMatch(/白桦茶馆|9876|已保存/);
  if (sample.shopName) expect(answer).toContain("云杉茶馆");
  const amounts = answer.replaceAll(",", "").match(/\d+(?:\.\d+)?/g) ?? [];
  expect(amounts.map(Number)).toEqual(sample.amount === undefined ? [] : [sample.amount]);
  if (sample.amount !== undefined) expect(calls).toContain("get_business_records");
  if (sample.entrance) {
    expect(calls).toContain("get_entrance_flow");
    expect(answer).toContain("未记录");
  }
}

/** 从真实 MCP 发现白名单内的工具和参数，按回合转发模型发起的调用并核对可见结果。 */
async function verifyTurn(
  store: AdmissionStore, sample: Sample, target: AdmissionTarget,
): Promise<void> {
  const listed = await store.client.listTools();
  const names = [
    /** 经营者在相应时段的填报值。 */
    "get_business_records",
    /** 入口观测，用于验证缺失和明确不查的样本。 */
    "get_entrance_flow",
  ];
  const dynamicTools = [];
  for (const { name, description, inputSchema } of listed.tools) {
    if (names.includes(name)) dynamicTools.push({ type: "function", name, description, inputSchema });
  }
  expect(dynamicTools).toHaveLength(names.length);
  const started = Date.now();
  const calls: string[] = [];
  let firstDeltaMs: number | undefined;
  let tokens: z.infer<typeof usage> | undefined;
  let toolBytes = 0;
  const messages = new Map<string, { text: string; firstMs: number }>();
  let answer = "";
  let threadId = "";
  let turnId = "";
  let interrupted = false;
  let accepted = false;

  /** 向本次子进程发送单行协议消息，测试数据和工具回执均不写日志。 */
  function send(message: Record<string, unknown>): void {
    codex.child.stdin.write(JSON.stringify(message) + "\n");
  }

  const codex = await startAdmissionCodex(target, names,
    /** 首次上游流建立后立即中断指定回合，单独验证中断受理与最终状态。 */
    (): boolean => {
      if (sample.interrupt && !interrupted) {
        if (!turnId) throw new Error("模型请求未关联已启动的回合");
        interrupted = true;
        store.revoke();
        send({ id: 4, method: "turn/interrupt", params: { threadId, turnId } });
        return true;
      }
      return false;
    },
  );
  try {
    const lines = createInterface({ input: codex.child.stdout });
    send({ id: 1, method: "initialize", params: {
      clientInfo: { name: "plaza", version: "1" }, capabilities: { experimentalApi: true },
    } });
    for await (const line of lines) {
      const { id, method, params, result, error } = envelope.parse(JSON.parse(line));
      if (error) throw new Error("App Server 请求失败，序号 " + id);
      if (method && id !== undefined) {
        if (method !== "item/tool/call" || interrupted || calls.length >= 3) {
          send({ id, error: { code: -32601, message: "本轮未授权" } });
          throw new Error("出现未授权的反向请求");
        }
        const call = z.object({
          threadId: z.literal(threadId), turnId: z.literal(turnId), namespace: z.null(),
          tool: z.enum(names), arguments: timeRangeSchema,
        }).parse(params);
        const receipt = CallToolResultSchema.parse(await store.client.callTool({
          name: call.tool, arguments: call.arguments,
        }, undefined, { timeout: 5000 }));
        const block = receipt.content[0];
        if (receipt.isError || block?.type !== "text") throw new Error("经营工具未返回有效回执");
        checkEvidence(sample, call.tool, call.arguments, block.text);
        calls.push(call.tool);
        toolBytes += Buffer.byteLength(block.text);
        send({ id, result: { success: true, contentItems: [{ type: "inputText", text: block.text }] } });
      } else if (id === 1) {
        z.object({ userAgent: z.string().startsWith("plaza/0.180.0 ") }).parse(result);
        send({ method: "initialized", params: {} });
        send({ id: 2, method: "thread/start", params: {
          model: codex.model, ephemeral: true, environments: [], isolatedDynamicTools: true, dynamicTools,
          baseInstructions: "你是门店经营诊断助手。",
          developerInstructions: "仅根据本轮授权的经营数据回答。缺失不等于零，不得声称写入。默认时间为本期，北京时间。",
        } });
      } else if (id === 2) {
        threadId = z.object({
          isolatedDynamicTools: z.literal(true), model: z.literal(codex.model), thread: z.object({ id: z.string().min(1) }),
        }).parse(result).thread.id;
        send({ id: 3, method: "turn/start", params: { threadId, input: [{ type: "text", text: sample.question }] } });
      } else if (id === 3) {
        turnId = z.object({ turn: z.object({ id: z.string().min(1) }) }).parse(result).turn.id;
      } else if (id === 4) {
        z.strictObject({}).parse(result);
        accepted = true;
      } else if (method === "item/agentMessage/delta") {
        const chunk = z.object({
          threadId: z.literal(threadId), turnId: z.literal(turnId), itemId: z.string(), delta: z.string(),
        }).parse(params);
        const message = messages.get(chunk.itemId) ?? { text: "", firstMs: Date.now() - started };
        message.text += chunk.delta;
        messages.set(chunk.itemId, message);
      } else if (method === "item/completed") {
        const completed = z.object({
          threadId: z.literal(threadId), turnId: z.literal(turnId),
          item: z.object({ type: z.literal("agentMessage"), id: z.string(), text: z.string(), phase: z.string().nullish() }),
        }).safeParse(params);
        if (!completed.success) continue;
        const { item } = completed.data;
        if (item.phase && item.phase !== "final_answer") continue;
        const message = messages.get(item.id);
        expect(message?.text).toBe(item.text);
        answer = item.text;
        firstDeltaMs = message?.firstMs;
      } else if (method === "thread/tokenUsage/updated") {
        tokens = z.object({
          threadId: z.literal(threadId), turnId: z.literal(turnId), tokenUsage: z.object({ total: usage }),
        }).parse(params).tokenUsage.total;
      } else if (method === "turn/completed") {
        const { turn } = z.object({
          threadId: z.literal(threadId), turn: z.object({ id: z.literal(turnId), status: z.string() }),
        }).parse(params);
        console.info("B1 联调", JSON.stringify({
          sample: sample.label, model: codex.model, status: turn.status, calls, toolBytes,
          firstDeltaMs, durationMs: Date.now() - started, tokens,
        }));
        if (sample.interrupt) {
          expect(turn.status).toBe("interrupted");
          expect(interrupted && accepted).toBe(true);
          expect(calls).toHaveLength(0);
          await codex.waitForDisconnect();
          const denied = await store.client.callTool({ name: "get_business_records", arguments: {} });
          expect(denied.isError).toBe(true);
        } else {
          expect(turn.status).toBe("completed");
          expect(firstDeltaMs).toBeDefined();
          expect(tokens).toBeDefined();
          checkAnswer(sample, calls, answer);
        }
        return;
      }
    }
    throw new Error("App Server 在回合结束前退出或超时");
  } finally {
    await codex.close();
  }
}

it.skipIf(process.env.B1_CODEX_LIVE_TEST !== "1").each(samples)("单店真实模型 · $label",
  /** 每条样本使用新库、独立租约和全新沙箱，失败时同样释放资源。 */
  async (sample: Sample): Promise<void> => {
    const { a1, b1 } = getServerRuntimeConfig().ai;
    const store = await startAdmissionStore(sample.question);
    try { await verifyTurn(store, sample, { a1, b1 }); }
    finally { await store.close(); }
  },
  75000,
);
