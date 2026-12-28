/**
 * B1 会话级经营工具。MCP 只接收业务参数，经营者、门店和租约由服务端
 * 根据当前请求头核验。参数或权限错误可以说明原因，底层数据库错误不对外透传。
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { clarificationTool } from "@/domain/b1/execution";
import { askSchema } from "@/server/b1/chat-input";
import { aggregateDatasetSchema, comparePeriodsSchema, describeDatasetSchema } from "@/server/b1/dataset";
import { proposalSchema } from "@/server/b1/note-proposals";
import { reportSchema } from "@/server/b1/report-generate";
import { areaSchema, photoSchema, placeSchema, reviewsSchema, walkSchema } from "@/server/b1/run-field";
import { openSchema, searchSchema } from "@/server/b1/run-materials";
import { citeSchema } from "@/server/b1/run-results";
import { methodSchema, runTool, toolScope, type RunTool } from "@/server/b1/run-tools";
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
  async function reply(extra: ToolMetadata, tool: RunTool): Promise<CallToolResult> {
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

  if (!scope || scope.store) {
    server.registerTool("get_store_overview", {
      description: "查看授权门店、本轮统计截止时间、默认时段和各店可用的数据类型。快照生成时间与统计截止时间可能不同。",
      inputSchema: z.strictObject({}), annotations: { readOnlyHint: true },
    },
    /** 查询当前会话范围，不接受模型指定门店。 */
    (input: Record<string, never>, extra: ToolMetadata): Promise<CallToolResult> => reply(extra, {
      kind: "store", operation: "get_store_overview", name: "门店概况", input,
      /** 使用当前令牌与经过约束的查询条件。 */
      execute: (): string => storeOverview(token),
    }));

    server.registerTool("get_traffic_summary", {
      description: "按机位与区域查询在场人数、有人时段占比和分时变化，只计完整落入时段的五分钟区间。画面可能包含员工，不代表独立顾客数。",
      inputSchema: trafficRangeSchema, annotations: { readOnlyHint: true },
    },
    /** 交付本期区域汇总和按需选择的分时数据。 */
    (input: z.infer<typeof trafficRangeSchema>, extra: ToolMetadata): Promise<CallToolResult> => reply(extra, {
      kind: "store", operation: "get_traffic_summary", name: "区域客流", input,
      /** 使用当前令牌与经过约束的查询条件。 */
      execute: (): string => trafficSummary(token, input),
    }));

    server.registerTool("compare_traffic_periods", {
      description: "比较两个等长且不重叠的时段，默认使用会话本期与对比期。仅比较同一机位和区域在相同星期、相同时刻都完整有效的观测，无法配对时不计算变化。",
      inputSchema: compareRangeSchema, annotations: { readOnlyHint: true },
    },
    /** 根据默认窗口或四个完整时间端点核对同期观测。 */
    (input: z.infer<typeof compareRangeSchema>, extra: ToolMetadata): Promise<CallToolResult> => reply(extra, {
      kind: "store", operation: "compare_traffic_periods", name: "同期客流", input,
      /** 使用当前令牌与经过约束的查询条件。 */
      execute: (): string => compareTraffic(token, input),
    }));

    server.registerTool("get_entrance_flow", {
      description: "分入口查询已确认的过线人次，按完整五分钟区间统计。方向不明确的事件不能推算为进出人数。",
      inputSchema: timeRangeSchema, annotations: { readOnlyHint: true },
    },
    /** 在单个统计窗口中核对各条门线。 */
    (input: z.infer<typeof timeRangeSchema>, extra: ToolMetadata): Promise<CallToolResult> => reply(extra, {
      kind: "store", operation: "get_entrance_flow", name: "入口客流", input,
      /** 使用当前令牌与经过约束的查询条件。 */
      execute: (): string => entranceFlow(token, input),
    }));

    server.registerTool("get_business_records", {
      description: "查询经营者填报、点位访问、顾客反馈、会员入会和评价任务。点位按完整小时，反馈、入会和任务按完整北京时间自然日统计。填报保留原始区间，重叠值不可累加。未记录不等于零。",
      inputSchema: timeRangeSchema, annotations: { readOnlyHint: true },
    },
    /** 在单个统计窗口中核对各经营来源的实际粒度。 */
    (input: z.infer<typeof timeRangeSchema>, extra: ToolMetadata): Promise<CallToolResult> => reply(extra, {
      kind: "store", operation: "get_business_records", name: "经营记录", input,
      /** 使用当前令牌与经过约束的查询条件。 */
      execute: (): string => businessRecords(token, input),
    }));
  }
  if (scope?.single) {
    server.registerTool("generate_report", {
      description: "为本轮生成一份可下载的经营报告。使用已核算结果或本轮补录的 resultId。正文沿用报告摘要，有真实明细时同时交付 Excel。只归档到当前会话。",
      inputSchema: reportSchema,
    },
    /** 报告引用由当前授权运行核对，文件和数值全部在服务端生成。 */
    (input: z.infer<typeof reportSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "report", name: "经营报告", input }));
    server.registerTool("search_workspace", {
      description: "按标题或笔记正文查找当前可见版本。仅选附件时限定到本轮清单。指定 note 和关键词时，在允许的店内可补充语义搜索。",
      inputSchema: searchSchema, annotations: { readOnlyHint: true },
    },
    /** 搜索不等于已读。 */
    (input: z.infer<typeof searchSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "search", name: "资料目录", input }));
    server.registerTool("open_workspace_file", {
      description: "按版本编号读取资料。CSV、XLSX 返回页签、行列与 datasetId，不返回表格正文。文本、PDF、DOCX 返回有限片段和提取缺口。照片和评价有专用工具。",
      inputSchema: openSchema, annotations: { readOnlyHint: true },
    },
    /** 模型不能指定路径或工作区。 */
    (input: z.infer<typeof openSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "file", name: "资料原件", input }));
    server.registerTool("get_analysis_method", {
      description: "按需查阅方法。b1-growth-pulse 适用于渠道、转化和增长，b1-review-reputation 适用于评价样本及主题。方法本身不提供门店事实。",
      inputSchema: methodSchema, annotations: { readOnlyHint: true },
    },
    /** 静态方法不计作数据来源。 */
    (input: z.infer<typeof methodSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "method", name: "分析方法", input }));
  }
  if (scope?.tables) {
    server.registerTool("describe_dataset", {
      description: "按 datasetId 取得工作表的字段编号、类型、全页缺失概况和少量短样本。样本不能代替整页统计。",
      inputSchema: describeDatasetSchema, annotations: { readOnlyHint: true },
    },
    /** 仅描述已登记的工作表。 */
    (input: z.infer<typeof describeDatasetSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "describe_dataset", name: "工作表字段", input }));
    server.registerTool("aggregate_dataset", {
      description: "对完整工作表或指定时间窗做计数、求和、均值和比率，可分组或按键去重。比率为百分数，总计使用全部有效记录。",
      inputSchema: aggregateDatasetSchema, annotations: { readOnlyHint: true },
    },
    /** 只接收字段编号和结构化指标。 */
    (input: z.infer<typeof aggregateDatasetSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "aggregate_dataset", name: "工作表汇总", input }));
    server.registerTool("compare_periods", {
      description: "按日期列对照两期，默认使用本轮北京时间窗口。保留两期分子、分母和分组数量变化，比率差为百分点。缺期或零分母不补零。",
      inputSchema: comparePeriodsSchema, annotations: { readOnlyHint: true },
    },
    /** 使用同一工作表和相同指标核对两期。 */
    (input: z.infer<typeof comparePeriodsSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "compare_periods", name: "两期比较", input }));
    server.registerTool("read_review_samples", {
      description: "按文件版本和页签读取评价。按明确的平台编号去重，返回覆盖、筛选计数、原文引用和分页样本。导入评价只代表样本。",
      inputSchema: reviewsSchema, annotations: { readOnlyHint: true },
    },
    /** 筛选只适用于已获授权的评价原件。 */
    (input: z.infer<typeof reviewsSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "reviews", name: "评价样本", input }));
  }
  if (scope?.photos) {
    server.registerTool("inspect_field_photo", {
      description: "按文件版本检查现场照片。仅选附件时只能使用已有的同版识别结果。新识别只对允许同时使用门店资料且已明确选中的照片开放。",
      inputSchema: photoSchema, annotations: { readOnlyHint: true },
    },
    /** 照片不接受外部链接。 */
    (input: z.infer<typeof photoSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "photo", name: "现场照片", input }));
  }
  if (scope?.proposals) {
    server.registerTool("propose_operating_note", {
      description: "经营者本人明确要求记住或更正本店事实时，按本轮原话提出待确认草案。转述、否定、引用和仅本轮资料不得提案。更正须经 open_workspace_file 核对指定笔记的 sourceRefs 中 fileId、version。草案未保存，不影响其他分析。",
      inputSchema: proposalSchema,
    },
    /** 工具不能提供已确认状态或授权经营者身份。 */
    (input: z.infer<typeof proposalSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "proposal", name: "笔记草案", input }));
  }
  if (scope?.store && scope.single) {
    server.registerTool("investigate_store_area", {
      description: "核查本店或经营者明确提供的地点、周边与步行路线。默认终点为本店，地点样本不能证明客流。",
      inputSchema: areaSchema, annotations: { readOnlyHint: true },
    },
    /** 由服务端校验地点来源。 */
    (input: z.infer<typeof areaSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "area", name: "门店周边", input }));
    server.registerTool("get_place_details", {
      description: "按同轮地图回执 references 中的 source 和 id 查询地点详情，缺失字段不能推断。",
      inputSchema: placeSchema, annotations: { readOnlyHint: true },
    },
    /** 查阅已经核实的供应商地点。 */
    (input: z.infer<typeof placeSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "place", name: "地点详情", input }));
    server.registerTool("compare_walking_origins", {
      description: "对比多个起点到同一目的地的真实步行路线。起点来自同轮地点引用或经营者明确提供的原话。",
      inputSchema: walkSchema, annotations: { readOnlyHint: true },
    },
    /** 未取得的路线不补为直线距离。 */
    (input: z.infer<typeof walkSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "walk", name: "步行路线", input }));
  }
  if (scope) {
    server.registerTool("cite_sources", {
      description: "标记本次结论实际采用的结果或正文。只接受本轮可用的 resultId 或实读文件 id，引用计算结果会同时标注原件。",
      inputSchema: citeSchema,
    },
    /** 引用由真实读取和计算记录验证。 */
    (input: z.infer<typeof citeSchema>, extra: ToolMetadata): Promise<CallToolResult> =>
      reply(extra, { kind: "cite", name: "回答依据", input }));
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
