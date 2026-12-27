/** 经营诊断 Agent 的会话级只读业务工具。 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { ShopError } from "@/server/shops/http";
import {
  businessRecords,compareTraffic,compareRangeSchema,entranceFlow,storeOverview,storeToolHeader,storeToolServer,
  timeRangeSchema,trafficSummary,
} from "@/server/b1/store-tools";

export const runtime="nodejs";
export const dynamic="force-dynamic";

export async function POST(request:Request) {
  const server=new McpServer({name:storeToolServer,version:"1.0.0"});
  const token=request.headers.get(storeToolHeader);
  async function reply(execute:()=>string){
    try{return {content:[{type:"text" as const,text:execute()}]};}
    catch(error){return {isError:true,content:[{type:"text" as const,text:error instanceof ShopError?error.message:"本次经营数据查询未完成。"}]};}
  }
  server.registerTool("get_store_overview",{
    description:"查看当前会话授权门店的基本信息、本轮统计时段和可用的数据类型。开始经营问题前按需调用；不需要先取得全部数据。",
    inputSchema:z.object({}).strict(),annotations:{readOnlyHint:true},
  },()=>reply(()=>storeOverview(token)));
  server.registerTool("get_traffic_summary",{
    description:"查询门店内不同摄像头区域在指定时段的在场人数、有人时段占比和分时变化。默认使用当前会话统计时段；只有传入 start 和 end 时才查询指定时段。结果只代表画面观测，可能包含员工，不代表独立顾客数。",
    inputSchema:timeRangeSchema.extend({includeHourly:z.boolean().optional().describe("是否同时返回按小时的变化，默认 true。")}).strict(),
    annotations:{readOnlyHint:true},
  },input=>reply(()=>trafficSummary(token,input)));
  server.registerTool("compare_traffic_periods",{
    description:"比较两个等长时段中各区域的平均在场人数和有人时段占比。默认比较当前会话的本期与对比期。工具只使用两期相同星期且同时段都有完整记录的部分；数据不足时会明确返回不可比较。",
    inputSchema:compareRangeSchema,annotations:{readOnlyHint:true},
  },input=>reply(()=>compareTraffic(token,input)));
  server.registerTool("get_entrance_flow",{
    description:"查询入口摄像头在指定时段的进出情况。默认使用当前会话统计时段。若方向识别不可靠，工具会直接返回不可作为进出人数使用的提示，不应自行从事件数量推算客流。",
    inputSchema:timeRangeSchema,annotations:{readOnlyHint:true},
  },input=>reply(()=>entranceFlow(token,input)));
  server.registerTool("get_business_records",{
    description:"查询经营者填报的营业额或订单数据、点位访问、顾客反馈、会员入会和评价任务。默认使用当前会话统计时段。未记录的项目代表没有数据，不代表数值为零。",
    inputSchema:timeRangeSchema,annotations:{readOnlyHint:true},
  },input=>reply(()=>businessRecords(token,input)));
  const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true,maxRequestBodySize:65536});
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {await server.close();}
}
