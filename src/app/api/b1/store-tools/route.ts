/**
 * B1 会话级只读经营工具。MCP 只接收统计参数，经营者、门店和租约由服务端
 * 根据当前请求头核验。参数或权限错误可以说明原因，底层数据库错误不对外透传。
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { clarificationTool } from "@/domain/b1/execution";
import { askSchema } from "@/server/b1/chat-input";
import { runTool, toolScope, type ReadTool } from "@/server/b1/run-tools";
import { ShopError } from "@/server/shops/http";
import {
  businessRecords, compareTraffic, compareRangeSchema, entranceFlow, storeOverview, storeToolHeader, storeToolServer,
  timeRangeSchema, trafficRangeSchema, trafficSummary,
} from "@/server/b1/store-tools";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 执行进程附带的调用编号独立于模型可填写的参数。 */
interface ToolMetadata { _meta?: { callId?: unknown; [key: string]: unknown } }

/** 在当前 HTTP 请求内注册经营查询并处理一条无状态 MCP 请求，结束时释放传输连接。 */
export async function POST(request: Request): Promise<Response> {
  const server = new McpServer({ name: storeToolServer, version: "1.0.0" });
  const token = request.headers.get(storeToolHeader);

  const grant = token?.startsWith("run_") ? token : undefined;
  let scope;
  try { scope = grant ? toolScope(grant) : undefined; }
  catch (error) {
    if (error instanceof ShopError) return new Response(null, { status: error.status });
    throw error;
  }

  /** 单轮工具只走本次授权。旧原生经营凭证仍由已有查询入口独立验证。 */
  async function reply(extra: ToolMetadata, tool: ReadTool): Promise<CallToolResult> {
    try {
      let text: string;
      if (grant) text = await runTool(grant, extra._meta?.callId, tool, request.signal);
      else if (tool.kind === "store") text = tool.execute();
      else throw new ShopError(403, "本轮工具授权无效。");
      return { content: [{ type: "text", text }] };
    } catch (error) {
      if (!(error instanceof ShopError)) {
        // 仅保留错误类型和有限调用帧，原始异常消息可能包含数据库路径或经营资料。
        const frames = error instanceof Error ? error.stack?.match(/^ +at .+$/gm)?.slice(0, 6) : undefined;
        console.error("[B1] 经营工具查询失败", tool.name, error instanceof Error ? error.name : "unknown", frames);
      }
      const text = error instanceof ShopError ? error.message : "本次经营数据查询未完成。";
      return { isError: true, content: [{ type: "text", text }] };
    }
  }

  if (!scope || scope.evidenceScope === "store") {
    server.registerTool("get_store_overview", {
      description: "查看授权门店、本轮统计截止时间、默认时段和各店可用的数据类型。快照生成时间与统计截止时间可能不同。",
      inputSchema: z.strictObject({}), annotations: { readOnlyHint: true },
    },
    /** 查询当前会话范围，不接受模型指定门店。 */
    (input: Record<string, never>, extra: ToolMetadata): Promise<CallToolResult> => reply(extra, {
      kind: "store", name: "门店概况", input,
      /** 使用当前令牌与经过约束的查询条件。 */
      execute: (): string => storeOverview(token),
    }));

    server.registerTool("get_traffic_summary", {
      description: "按机位与区域查询在场人数、有人时段占比和分时变化，只计完整落入时段的五分钟区间。画面可能包含员工，不代表独立顾客数。",
      inputSchema: trafficRangeSchema, annotations: { readOnlyHint: true },
    },
    /** 交付本期区域汇总和按需选择的分时数据。 */
    (input: z.infer<typeof trafficRangeSchema>, extra: ToolMetadata): Promise<CallToolResult> => reply(extra, {
      kind: "store", name: "区域客流", input,
      /** 使用当前令牌与经过约束的查询条件。 */
      execute: (): string => trafficSummary(token, input),
    }));

    server.registerTool("compare_traffic_periods", {
      description: "比较两个等长且不重叠的时段，默认使用会话本期与对比期。仅比较同一机位和区域在相同星期、相同时刻都完整有效的观测，无法配对时不计算变化。",
      inputSchema: compareRangeSchema, annotations: { readOnlyHint: true },
    },
    /** 根据默认窗口或四个完整时间端点核对同期观测。 */
    (input: z.infer<typeof compareRangeSchema>, extra: ToolMetadata): Promise<CallToolResult> => reply(extra, {
      kind: "store", name: "同期客流", input,
      /** 使用当前令牌与经过约束的查询条件。 */
      execute: (): string => compareTraffic(token, input),
    }));

    server.registerTool("get_entrance_flow", {
      description: "分入口查询已确认的过线人次，按完整五分钟区间统计。方向不明确的事件不能推算为进出人数。",
      inputSchema: timeRangeSchema, annotations: { readOnlyHint: true },
    },
    /** 在单个统计窗口中核对各条门线。 */
    (input: z.infer<typeof timeRangeSchema>, extra: ToolMetadata): Promise<CallToolResult> => reply(extra, {
      kind: "store", name: "入口客流", input,
      /** 使用当前令牌与经过约束的查询条件。 */
      execute: (): string => entranceFlow(token, input),
    }));

    server.registerTool("get_business_records", {
      description: "查询经营者填报、点位访问、顾客反馈、会员入会和评价任务。点位按完整小时，反馈、入会和任务按完整北京时间自然日统计。填报保留原始区间，重叠值不可累加。未记录不等于零。",
      inputSchema: timeRangeSchema, annotations: { readOnlyHint: true },
    },
    /** 在单个统计窗口中核对各经营来源的实际粒度。 */
    (input: z.infer<typeof timeRangeSchema>, extra: ToolMetadata): Promise<CallToolResult> => reply(extra, {
      kind: "store", name: "经营记录", input,
      /** 使用当前令牌与经过约束的查询条件。 */
      execute: (): string => businessRecords(token, input),
    }));
  }
  if (scope?.files.length) {
    server.registerTool("open_workspace_file", {
      description: "按选中文件编号读取本轮授权的 CSV 或文本。truncated 表示仅取得开头，不能据此推算全表。",
      inputSchema: z.strictObject({ id: z.uuid().describe("选中文件清单中的版本编号。") }),
      annotations: { readOnlyHint: true },
    },
    /** 文件版本逐一核对，不接受路径或任意工作区标识。 */
    (input: { id: string }, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "file", name: "所选资料", input }));
  }
  if (scope && !scope.skip) {
    server.registerTool(clarificationTool, {
      description: "关键条件缺失并且无法从授权资料核实时向经营者提问。本轮结束，答案将在新的轮次中提供。",
      inputSchema: askSchema,
    },
    /** 追问成功即结束本轮，不能长时间占用原生线程。 */
    (input: z.infer<typeof askSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "ask", name: "经营追问", input }));
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: 65536,
  });
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
