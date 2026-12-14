/** 经营工作台在 QwenPaw-Data 原生 MCP 清单内注册的会话级只读调查工具。 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { mapFromNative, mapToolServer, walksFromNative, detailsFromNative } from "@/server/b1/field-investigation";
import { openNativeWorkspaceFile, searchNativeWorkspace } from "@/server/b1/workspace-host";
import { mapRequestSchema } from "@/server/b1/map-investigation";
import { ShopError } from "@/server/shops/http";

export const runtime="nodejs";
export const dynamic="force-dynamic";
// 坐标只能由店主确认或由地图服务返回，原生工具面向模型只接受可核对的地点原文。
const nativeInput=mapRequestSchema.pick({address:true,city:true,keyword:true,origin:true,radiusMeters:true}).extend({
  address:mapRequestSchema.shape.address.describe("终点门店。默认使用本会话已保存门店，留空即可。另指定地标时照抄用户的地标名，例如上海环球金融中心。不要自行补充门牌、城区或经纬度。"),
  origin:mapRequestSchema.shape.origin.describe("顾客步行出发点。直接使用用户给出的地标名或前次查询实际返回的地点名，不要添加推测的地址或入口。"),
  city:mapRequestSchema.shape.city.describe("可选的城市。只在用户、门店资料已给出时填写。"),
  keyword:mapRequestSchema.shape.keyword.describe("仅调查附近的业态/设施时填写，如咖啡店、写字楼。仅询问路线时省略。"),
});
export async function POST(request:Request) {
  const server=new McpServer({name:mapToolServer,version:"1.0.0"});
  server.registerTool("investigate_store_area",{
    description:"调查当前会话门店的地理位置、周边同类门店/设施及步行可达性。默认使用已确认的门店地址。keyword 为同类业态或周边设施；origin 为店主提及的步行出发地点。需要起点或门店地址时请询问。只报告回执中的地图来源、点位和路线。",
    inputSchema:nativeInput,
    annotations:{readOnlyHint:true},
  },async input=>{
    try {return {content:[{type:"text",text:await mapFromNative(request.headers.get("x-b1-map-access"),input,request.signal)}]};}
    catch(error){return {isError:true,content:[{type:"text",text:error instanceof ShopError ? error.message : "本次工具调用未完成。"}]};}
  });
  const reference = z.object({source:z.string().trim().min(1).max(80),id:z.string().trim().min(1).max(160)}).strict();
  const access = request.headers.get("x-b1-map-access");
  async function reply(execute: () => Promise<string>) {
    try {return {content:[{type:"text" as const,text:await execute()}]};}
    catch(error) {return {isError:true,content:[{type:"text" as const,text:error instanceof ShopError ? error.message : "本次工具调用未完成。"}]};}
  }
  server.registerTool("get_place_details",{
    description:"沿已有地图回执的 references 按来源和原始地点 ID 深入核查类别、营业时间、评分和人均字段。只提供来源实际返回的字段。评价正文使用店主提供的评价资料。",
    inputSchema:z.object({refs:z.array(reference).min(1).max(5)}).strict(),
    annotations:{readOnlyHint:true},
  }, input => reply(() => detailsFromNative(access,input.refs,request.signal)));
  server.registerTool("compare_walking_origins",{
    description:"比较 1 至 5 个起点步行到本店或指定目的地的距离与预计耗时。优先照抄回执 references 的来源和 ID，也可使用店主给出的具体地点原文。",
    inputSchema:z.object({origins:z.array(z.union([reference,z.object({name:z.string().trim().min(1).max(200)}).strict()])).min(1).max(5),
      city:nativeInput.shape.city,address:nativeInput.shape.address}).strict(),annotations:{readOnlyHint:true},
  }, input => reply(() => walksFromNative(access,input,request.signal)));
  server.registerTool("search_workspace",{
    description:"按需查询本店共享资料和当前会话的经营笔记、原件、分析成果、过程文件。query 是文件名或笔记正文的短关键词，可留空查看最近条目。最多返回 10 个元数据；需要数据时用 open_workspace_file。",
    inputSchema:z.object({query:z.string().trim().max(160).optional(),kind:z.enum(["upload","note","result","process"]).optional()}).strict(),
    annotations:{readOnlyHint:true},
  }, input=>reply(async()=>JSON.stringify(searchNativeWorkspace(access,input.query??"",input.kind))));
  server.registerTool("open_workspace_file",{
    description:"将 search_workspace 找到的资料版本打开为当前分析会话中的文件。用返回的 path 读取实际内容，保留 id 或路径以供商家核对。",
    inputSchema:z.object({id:z.uuid()}).strict(),
  },input=>reply(async()=>JSON.stringify(await openNativeWorkspaceFile(access,input.id,request.signal))));
  const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true,maxRequestBodySize:65536});
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {await server.close();}
}
