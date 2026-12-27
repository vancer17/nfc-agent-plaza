// @vitest-environment node
/** 从 B1 私有 HTTP 路由校验原生对话的调用、暂停与恢复，以及本店授权边界。 */
import { createHash,randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as historyGET } from "@/app/api/merchant/shops/[id]/diagnosis/chat/history/route";
import { lookupWorkbookSubmission, saveWorkbookHistory } from "./history";
import { historySchema } from "./host-chat-store";
import { withShopDb } from "@/server/shops/store";
import type { HistoryDetail,HistoryItem } from "@/domain/b1/history";
import { POST, DELETE } from "@/app/api/merchant/shops/[id]/diagnosis/chat/route";
import { readChatMeasures, listB1Windows } from "./private-inputs";
import { getWorkspaceAttachments, saveWorkspaceUpload } from "./workspace-store";
import * as operatingNotes from "./notes";
import { workspaceTurn } from "./workspace-artifacts";
import { readB1Evidence } from "./evidence";
import { createShop, getShop, saveShop } from "@/server/shops/store";
import type { ChatEvent } from "./host-chat-events";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

const key = "c".repeat(64), owner = createHash("sha256").update(key).digest("hex");
const asOf = "2026-01-10T04:00:00.000Z";
let dir: string, shop: string, clarificationConflictOnce: boolean, holdEvents: boolean, readbackStatus: string, readbackEvents: Response|undefined, eventReads: number;
const requests: {path:string;body:Record<string,unknown>}[] = [];
const eventBatches: Response[] = [];
function events(...payloads: Record<string,unknown>[]) {
  const sse = payloads.map((payload,i)=>`id: ${payload.sequence_number ?? i}\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`).join("");
  return new Response(sse,{headers:{"Content-Type":"text/event-stream"}});
}
function message(id: string,text: string) {
  return {object:"message",type:"message",role:"assistant",id,status:"completed",content:[{type:"text",text}]};
}
function tool(name: string,args: unknown) {
  return {object:"message",type:"plugin_call",role:"assistant",id:"tool",status:"completed",sequence_number:23,
    content:[{type:"data",data:{name,call_id:"call_native",arguments:JSON.stringify(args)}}]};
}
function call(body: unknown,method="POST",cookie=key, target=shop,signal?:AbortSignal) {
  const request = new Request("https://example.test/api/merchant/shops/"+target+"/diagnosis/chat",{
    method,headers:{Cookie:"shop_manager="+cookie,Origin:"https://example.test"},body:JSON.stringify(body),signal,
  });
  return (method === "POST" ? POST : DELETE)(request,{params:Promise.resolve({id:target})});
}
async function read(response: Response): Promise<ChatEvent[]> {
  expect(response.status).toBe(200);
  return (await response.text()).trim().split("\n\n").map(line=>JSON.parse(line.slice(6)) as ChatEvent);
}
function session(events: ChatEvent[]) {
  const first = events[0]; expect(first?.type).toBe("session");
  if (first.type !== "session") throw new Error("missing session");
  return first.sessionId;
}
beforeEach(()=>{
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  clarificationConflictOnce = false; holdEvents = false; readbackStatus = "completed"; readbackEvents = undefined; eventReads = 0;
  dir = mkdtempSync(join(tmpdir(),"b1-native-chat-")); requests.length=0; eventBatches.length=0;
  vi.stubEnv("SHOP_DATA_DIR",dir); shop=createShop(owner,{name:"测试店",category:"restaurant"}).merchant.id;
  vi.stubEnv("B1_HOST_SHOP_ID",shop); vi.stubEnv("B1_HOST_DATA_FILE",join(dir,"snapshot.sqlite"));
  vi.stubEnv("B1_HOST_DATASOURCE_ID","ds-private"); vi.stubEnv("QWENPAW_DATA_API_TOKEN","unit-private");
  vi.stubGlobal("fetch",vi.fn(async (url: string,init: RequestInit)=>{
    const u=new URL(url),path=u.pathname;
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer unit-private");
    requests.push({path:path+u.search,body:init.body instanceof FormData ? {multipart:true} : init.body ? JSON.parse(String(init.body)) : {}});
    if (path.endsWith("/artifacts")) return Response.json({artifacts:[]});
    if (path.endsWith("/files/upload")) {
      const name=init.body instanceof FormData ? (init.body.get("file") as File).name : "";
      return Response.json({path:"uploads/"+(/^[0-9a-f-]{36}\./.test(name)?name:"经营补充-12345.csv")});
    }
    if (path === "/api/sessions/ses_native" && init.method==="DELETE") return Response.json({ok:true});
    if (path === "/api/sessions") return Response.json({session:{id:"ses_native"}});
    if (path === "/api/console/chat") return Response.json({chat:{id:"chat_native"}});
    if (path.endsWith("/snapshot")) return Response.json({session:{id:"ses_native",datasource_id:"ds-private"},has_more:false,
      chats:[{id:"chat_native",session_id:"ses_native",status:readbackStatus}]});
    if (holdEvents && path.endsWith("/events")) {
      return new Response(new ReadableStream({start(controller) {
        const aborted=()=>controller.error(new Error("canceled"));
        if (init.signal?.aborted) aborted();
        else init.signal?.addEventListener("abort",aborted,{once:true});
      }}),{headers:{"Content-Type":"text/event-stream"}});
    }
    if (path.endsWith("/events")) {
      eventReads++;
      return readbackEvents && eventReads>1 && u.searchParams.get("after_sequence_number")==="-1" ? readbackEvents : eventBatches.shift()!;
    }
    if (path.endsWith("/clarification/answer") && clarificationConflictOnce) {
      clarificationConflictOnce=false;
      return Response.json({code:"CONFLICT"},{status:409});
    }
    if (path.endsWith("/clarification/answer") || path.endsWith("/chat/stop")) return Response.json({chat:{id:"chat_native"}});
    throw new Error("unexpected URL");
  }));
});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});});

it("用选定门店数据源运行原生计划，对话正文排除内部推理、工具回包和执行前的过渡文字",async()=>{
  eventBatches.push(events(
    {object:"message",type:"reasoning",role:"assistant",id:"r"},
    {object:"content",type:"text",msg_id:"r",delta:true,text:"INTERNAL_REASONING"},
    message("m1","执行前说明"),tool("PlanCreate",{tasks:[{subject:"检查触点覆盖"}]}),
    tool("mcp__context-manager__execute_read",{}),
    {object:"message",type:"plugin_call_output",role:"tool",id:"raw",content:[{type:"text",text:"RAW_SQL"}]},
    {object:"message",type:"message",role:"assistant",id:"m2",status:"in_progress"},
    {object:"content",type:"text",msg_id:"m2",delta:true,text:"入口记录"},
    message("m2","入口记录只能说明扫码变化。"),{object:"response",status:"completed"}));
  const output=await read(await call({message:"为什么人少了？",asOf}));
  expect(session(output)).not.toBe("ses_native");
  expect(output).toContainEqual({type:"delta",text:"入口记录"});
  expect(output.some(e=>e.type==="progress" && e.clearDraft && e.text.includes("检查触点覆盖"))).toBe(true);
  expect(output.at(-1)).toEqual({type:"done",text:"入口记录只能说明扫码变化。",turnId:"chat_native"});
  expect(JSON.stringify(output)).not.toMatch(/RAW_SQL|INTERNAL_REASONING/);
  expect(requests[1].body).toMatchObject({session_id:"ses_native",datasource_id:"ds-private"});
  const prompt=String(requests.find(row=>row.path==="/api/console/chat")?.body.text);
  expect(prompt).toContain("b1_store");
  expect(prompt).not.toMatch(/zone_occupancy_5m|有效观测秒|uncertain/);
  const stored=(await storedDetail(session(output))).turns[0].progress;
  expect(stored).toContainEqual({kind:"plan",text:expect.stringContaining("检查触点覆盖")});
  expect(stored).toContainEqual({kind:"tool",tool:"execute_read",text:"正在查询门店数据"});
});

it("完成信号缺少消息终态时回读同一原生轮次，仅接受覆盖已展示前缀的完整正文",async()=>{
  eventBatches.push(events(
    {object:"message",type:"message",role:"assistant",id:"m",status:"in_progress",sequence_number:1},
    {object:"content",type:"text",msg_id:"m",delta:true,text:"标题",sequence_number:2},
    {object:"response",status:"completed",sequence_number:3}));
  readbackEvents=events(
    {object:"message",type:"message",role:"assistant",id:"m",status:"in_progress",sequence_number:1},
    {object:"content",type:"text",msg_id:"m",delta:true,text:"标题",sequence_number:2},
    {object:"content",type:"text",msg_id:"m",delta:true,text:"\n\n完整结论",sequence_number:3},
    message("m","标题\n\n完整结论"),{object:"response",status:"completed",sequence_number:5});
  const output=await read(await call({message:"核对完整性",asOf}));
  expect(output.at(-1)).toEqual({type:"done",text:"标题\n\n完整结论",turnId:"chat_native"});
  expect(output.some(event=>event.type==="error")).toBe(false);
  expect(requests.filter(row=>row.path.includes("/snapshot?limit=25"))).toHaveLength(1);
  expect(requests.filter(row=>row.path.includes("/events?after_sequence_number=-1"))).toHaveLength(2);
});

it("回读仍不完整时保留部分正文和明确错误，刷新历史后仍可恢复",async()=>{
  readbackStatus="failed";
  eventBatches.push(events(
    {object:"message",type:"message",role:"assistant",id:"m",status:"in_progress"},
    {object:"content",type:"text",msg_id:"m",delta:true,text:"仅有标题"},
    {object:"response",status:"completed"}));
  const output=await read(await call({message:"核对部分回答",asOf}));
  expect(output.at(-1)).toMatchObject({type:"error",code:"incomplete_response",partialText:"仅有标题"});
  const detail=await storedDetail(session(output));
  expect(detail.turns.at(-1)).toMatchObject({answer:"仅有标题",error:expect.stringContaining("未能确认")});
});

it("文件归档缺项独立保存并随完成事件提示，不拼接进回答正文",async()=>{
  eventBatches.push(events(message("m","主要结论。[明细](#artifact:reports/missing.csv)"),{object:"response",status:"completed"}));
  const output=await read(await call({message:"核对报告文件",asOf}));
  expect(output.at(-1)).toMatchObject({type:"done",text:"主要结论。[明细](#artifact:reports/missing.csv)",
    archiveWarning:expect.stringContaining("部分文件未能归档")});
  const detail=await storedDetail(session(output));
  expect(detail.turns.at(-1)).toMatchObject({answer:"主要结论。[明细](#artifact:reports/missing.csv)",
    archiveWarning:expect.stringContaining("部分文件未能归档")});
});

it("原生追问可跨 HTTP 请求恢复同一任务；时间窗、经营范围验证先行，错误答案数量可以重新填写",async()=>{
  eventBatches.push(events(tool("ask_user_question",{title:"无效问题",questions:[{question:"错误键",multi_select:false,options:[{label:"不应该显示"}]}]}),
    tool("ask_user_question",{title:"请确认经营口径",questions:[
    {question:"核对哪一项？",multiSelect:false,options:[{label:"堂食"}]},{question:"范围？",multiSelect:false,options:[{label:"整店"}]}]})));
  const request={message:"为什么生意不好？",period:"lastWeek",asOf};
  const output=await read(await call(request)), sid=session(output);
  expect(output.at(-1)).toMatchObject({type:"clarification",questions:["核对哪一项？","范围？"]});
  expect((await call({...request,sessionId:sid,period:"week"})).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await call({...request,sessionId:sid},"POST","d".repeat(64))).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  expect((await call({...request,sessionId:sid,answers:["堂食"]})).status).toBe(422);
  eventBatches.push(events(message("m3","仅堂食渠道可以比较。"),{object:"response",status:"completed"}));
  clarificationConflictOnce=true;
  const reply=await read(await call({...request,sessionId:sid,answers:["堂食","午间"]}));
  expect(reply.at(-1)).toEqual({type:"done",text:"仅堂食渠道可以比较。",turnId:"chat_native"});
  expect(requests.filter(r=>r.path==="/api/console/chat")).toHaveLength(1);
  expect(requests.find(r=>r.path.endsWith("/clarification/answer"))?.body).toMatchObject({
    clarification_id:"call_native",result:{status:"answered",answers:[
      {question:"核对哪一项？",selected_options:["堂食"],custom_text:null},{question:"范围？",selected_options:[],custom_text:"午间"},
    ]}});
  expect(requests.some(r=>r.path.includes("after_sequence_number=23"))).toBe(true);
});

it("拒绝跨店、客户端指定数据源和伪造上游会话；上游流提前中断不会生成假结论",async()=>{
  const another=createShop(owner,{name:"其他店",category:"hotel"}).merchant.id;
  expect((await call({message:"看下"},"POST",key,another)).status).toBe(503);
  expect((await call({message:"看下",datasource_id:"other"})).status).toBe(422);
  expect((await call({message:"看下",sessionId:"ses_native"})).status).toBe(422);
  expect(requests).toHaveLength(0);
  eventBatches.push(events(message("t1","尚在分析")));
  const output=await read(await call({message:"请诊断"}));
  expect(output.at(-1)).toMatchObject({type:"error"});
  expect(requests.at(-1)?.path).toContain("/api/console/chat/stop?");
});
it("放弃待回答的澄清会调用上游实际停止接口",async()=>{
  eventBatches.push(events(tool("ask_user_question",{title:"请补充",questions:[{question:"时段？",multiSelect:false,options:[{label:"今天"}]}]})));
  const output=await read(await call({message:"看下",asOf}));
  expect((await call({sessionId:session(output),asOf},"DELETE")).status).toBe(200);
  expect(requests.at(-1)?.path).toContain("/api/console/chat/stop?");
});

it("保留原生多选的各选项与用户补充文字，拒绝伪造的选项",async()=>{
  eventBatches.push(events(tool("ask_user_question",{title:"选择核对渠道",questions:[
    {question:"关注哪些渠道？",multiSelect:true,options:[{label:"线上"},{label:"堂食"}]},
  ]})));
  const output=await read(await call({message:"比较渠道",asOf})), sid=session(output);
  expect(output.at(-1)).toMatchObject({type:"clarification",multiSelect:[true]});
  const base={message:"都看",answers:["限午间"],sessionId:sid,asOf};
  expect((await call({...base,selections:[["伪造选项"]]})).status).toBe(422);
  eventBatches.push(events(message("last","将比较两个渠道。"),{object:"response",status:"completed"}));
  await read(await call({...base,selections:[["线上","堂食"]]}));
  expect(requests.find(r=>r.path.endsWith("/clarification/answer"))?.body).toMatchObject({
    result:{answers:[{selected_options:["线上","堂食"],custom_text:"限午间"}]},
  });
});


it("浏览器中途取消会解除原生流并停止同一 chat",async()=>{
  holdEvents=true;
  const controller=new AbortController();
  const response=await call({message:"开始核查",asOf},"POST",key,shop,controller.signal);
  const reader=response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('"type":"session"');
  controller.abort();
  await reader.cancel();
  await vi.waitFor(()=>expect(requests.at(-1)?.path).toContain("/api/console/chat/stop?"));
});

function pauseForOrders() {
  eventBatches.push(events(tool("ask_user_question",{title:"核对订单",questions:[
    {question:"同一经营范围内这两期各多少单？",multiSelect:false,options:[{label:"填写记录"},{label:"跳过"}]},
  ]})));
}

it("资料补录按本店及周期入库，实际零值可写，未填的字段保持未知，再恢复同一原生调用",async()=>{
  pauseForOrders();
  const sid=session(await read(await call({message:"怎么生意不好",asOf})));
  const supplement={scope:"堂食",estimated:false,saveToShop:true,metrics:[{metric:"orders",previous:100,current:0}]};
  const args={sessionId:sid,message:"补充订单",asOf,supplement};
  expect((await call({...args,clarificationId:"stale"})).status).toBe(409);
  eventBatches.push(events(message("m","已重新取数"),{object:"response",status:"completed"}));
  expect((await read(await call({...args,clarificationId:"call_native"}))).at(-1)).toMatchObject({type:"done",turnId:"chat_native"});
  const snapshot=new DatabaseSync(join(dir,"snapshot.sqlite"),{readOnly:true});
  try {
    expect(snapshot.prepare("SELECT period,amount FROM merchant_measures WHERE measure='已支付订单' ORDER BY period").all())
      .toEqual([{period:"current",amount:0},{period:"previous",amount:100}]);
    expect(snapshot.prepare("SELECT COUNT(*) n FROM merchant_measures").get()?.n).toBe(2);
    const evidence=readB1Evidence(getShop(shop)!,"week",new Date(asOf));
    expect(readChatMeasures(evidence)).toEqual([{scope:"堂食",label:"已支付订单",unit:"单",estimated:false,previous:100,current:0}]);
    expect(listB1Windows(shop)[0].kinds).toContain("chat");

  } finally {snapshot.close();}
  expect(requests.filter(r=>r.path==="/api/console/chat")).toHaveLength(1);
});

it("主动跳过作为原生答复继续，重复提交不会开始另一轮",async()=>{
  pauseForOrders();
  const sid=session(await read(await call({message:"人少了吗",asOf})));
  eventBatches.push(events(message("m","仅可说明触点次数"),{object:"response",status:"completed"}));
  const reply={message:"跳过",skip:true,clarificationId:"call_native",sessionId:sid,asOf};
  await read(await call(reply));
  const record=requests.find(r=>r.path.endsWith("/clarification/answer"));
  expect(record?.body).toMatchObject({result:{status:"answered",answers:[{selected_options:[],custom_text:expect.stringContaining("主动跳过")}]}});
  expect((await call(reply)).status).toBe(409);
});

it("将工作表交给暂停中的同一原生会话，导入失败可重试",async()=>{
  pauseForOrders();
  const sid=session(await read(await call({message:"分析堂食",asOf})));
  const form=new FormData();
  form.set("payload",JSON.stringify({message:"已上传工作表",asOf,sessionId:sid,clarificationId:"call_native"}));
  const url="https://example.test/api/merchant/shops/"+shop+"/diagnosis/chat";
  const submit=()=>POST(new Request(url,{method:"POST",headers:{Cookie:"shop_manager="+key,Origin:"https://example.test"},body:form}),{params:Promise.resolve({id:shop})});
  form.set("file",new File(["只含表头"],"异常.csv"));
  expect((await submit()).status).toBe(422);
  form.set("file",new File(["周期,堂食订单\n上期,80\n本期,64"],"堂食.csv"));
  eventBatches.push(events(message("m","已对比"),{object:"response",status:"completed"}));
  await read(await submit());
  expect(requests.find(r=>r.path.endsWith("/files/upload"))?.path).toBe("/api/sessions/ses_native/files/upload");
  expect(JSON.stringify(requests.find(r=>r.path.endsWith("/clarification/answer"))?.body)).toContain("uploads/经营补充-12345.csv");
  expect(requests.filter(r=>r.path==="/api/console/chat")).toHaveLength(1);
});

function history(id?:string,target=shop,cookie=key) {
  const req=new Request("https://example.test/diagnosis/chat/history"+(id?"?sessionId="+id:""),{headers:{Cookie:"shop_manager="+cookie}});
  return historyGET(req,{params:Promise.resolve({id:target})});
}
async function storedDetail(id:string):Promise<HistoryDetail> {
  const res=await history(id);
  expect(res.status).toBe(200);
  return (await res.json()).session;
}

it("在 A 补数前另开 B，可重开原问题、保留独立回复并按原生轮次取回历史报告",async()=>{
  eventBatches.push(events(tool("ask_user_question",{title:"请补两期数",questions:[
    {question:"上周有多少单？",multiSelect:false,options:[{label:"有汇总数据"}]}]})));
  const a=session(await read(await call({asOf,period:"lastWeek",message:"堂食为什么下降？"})));
  eventBatches.push(events(message("b","按现有收银记录共 100 单。"),{object:"response",status:"completed"}));
  const b=session(await read(await call({asOf,period:"week",message:"查询本周订单"})));
  const before=requests.length;
  const list=(await (await history()).json()).sessions as HistoryItem[];
  expect(list).toHaveLength(2);
  expect(list[0]).toMatchObject({id:b,title:"查询本周订单",period:"week",status:"done"});
  expect(list[1]).toMatchObject({id:a,title:"堂食为什么下降？",period:"lastWeek",status:"waiting"});
  expect((await storedDetail(a)).turns[0]).toMatchObject({question:"堂食为什么下降？",clarification:{id:"call_native"},responded:false});
  expect((await storedDetail(b)).turns[0]).toMatchObject({answer:"按现有收银记录共 100 单。",turnId:"chat_native"});
  expect(requests).toHaveLength(before);
  eventBatches.push(events(message("completeA","补充数据已收到。"),{object:"response",status:"completed"}));
  await read(await call({asOf,period:"lastWeek",sessionId:a,message:"上周 0 单",answers:["上周 0 单"],clarificationId:"call_native"}));
  const done=await storedDetail(a);
  expect(done.status).toBe("done");
  expect(done.turns).toHaveLength(2);
  expect(done.turns[0].responded).toBe(true);
  expect(done.turns[1]).toMatchObject({question:"上周 0 单",answer:"补充数据已收到。",turnId:"chat_native"});
  expect(JSON.stringify(done)).not.toMatch(/经营者的问题：|RAW_SQL|ses_native|ds-private/);
  expect((await call({sessionId:a,asOf,period:"lastWeek",message:"再提交",answers:["0"],clarificationId:"call_native"})).status).toBe(409);
  expect((await storedDetail(a)).turns).toHaveLength(2);
});

it("门店范围与绑定数据源校验；单表历史与原始附件分离，重试复用一条记录",async()=>{
  const requestId=randomUUID();
  const input={owner,shop,period:"week" as const,asOf,requestId,fileName:"渠道.xlsx",question:"各渠道成交额？",
    report:{summary:"已核算",columns:["渠道","金额"],rows:[["堂食",0]],query:"select 渠道,金额 from 表",partial:false,inputRows:1}};
  const single=saveWorkbookHistory(input);
  const replay=saveWorkbookHistory({...input,report:{...input.report,rows:[["堂食",9]]}});
  expect(single).toEqual(replay);
  expect(lookupWorkbookSubmission("其他经营者",shop,requestId)).toBeNull();
  expect((await storedDetail(single.id)).workbook).toEqual({fileName:input.fileName,question:input.question,report:input.report});
  expect((await history(single.id,shop,"")).status).toBe(200);
  expect((await history(single.id,shop,"d".repeat(64))).status).toBe(200);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await history(single.id)).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  const other=createShop(owner,{name:"另一家店",category:"restaurant"}).merchant.id;
  expect((await history(single.id,other)).status).toBe(404);
  expect((await (await history(undefined,other)).json()).sessions).toEqual([]);
  eventBatches.push(events(message("m","本周堂食已核对。"),{object:"response",status:"completed"}));
  const a=session(await read(await call({asOf,message:"堂食"})));
  vi.stubEnv("B1_HOST_DATASOURCE_ID","别的绑定");
  expect((await history(a)).status).toBe(404);
  expect((await (await history()).json()).sessions.map((s:HistoryItem)=>s.id)).toEqual([single.id]);
  expect((await history(single.id)).status).toBe(200);
});

it("过期的追问保留原问题与截止信息，允许在同一会话直接重新提问",async()=>{
  eventBatches.push(events({...tool("ask_user_question",{title:"请补数",questions:[
    {question:"上期进店人数？",multiSelect:false,options:[{label:"提供实数"}]}]}),metadata:{expires_at:"2020-01-01T00:00:00Z"}}));
  const a=session(await read(await call({asOf,message:"比较实体客流"})));
  expect(await storedDetail(a)).toMatchObject({status:"expired",turns:[{responded:true,clarification:{questions:["上期进店人数？"]}}]});
  eventBatches.push(events(message("m","还有一条新问题。"),{object:"response",status:"completed"}));
  const follow=await read(await call({asOf,sessionId:a,message:"请重新核查这次的客流数据"}));
  expect(follow.at(-1)).toMatchObject({type:"done",text:"还有一条新问题。"});
});

it("旧版本原生记录先校验本地占有关系，仅回填已知用户字段与公开最终回答",async()=>{
  const legacy=randomUUID();
  withShopDb(db=>{
    historySchema(db);
    db.prepare(`INSERT INTO b1_host_sessions(id,owner,shop,datasource,period,as_of,upstream) VALUES(?,?,?,?,?,?,?)`)
      .run(legacy,owner,shop,"ds-private","lastWeek",asOf,"ses_older");
  });
  const paths:string[]=[];
  vi.stubGlobal("fetch",vi.fn(async(url:string)=>{
    const path=new URL(url).pathname; paths.push(path);
    if (path.endsWith("/snapshot")) return Response.json({session:{id:"ses_older",datasource_id:"ds-private",updated_at:asOf},has_more:false,
      chats:[{id:"chat_before",session_id:"ses_older",sequence:1,status:"completed",started_at:asOf,completed_at:asOf,
        user_input:"门店经营诊断，店名：测试店。\n经营者的问题：\nINTERNAL INPUT\n经营者的问题：\n上周有多少进店？",active_duration_ms:40}]});
    return events({object:"message",type:"reasoning",role:"assistant",id:"r"},
      {object:"content",type:"text",msg_id:"r",delta:true,text:"SECRET REASONING"},
      message("m","该周观测值为零。"),{object:"response",status:"completed"});
  }));
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await history(legacy,shop,"d".repeat(64))).status).toBe(404);
  expect(paths).toHaveLength(0);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  const list=(await (await history()).json()).sessions;
  expect(list[0].title).toBe("上周有多少进店？");
  const recovering=await storedDetail(legacy);
  expect(recovering).toMatchObject({kind:"diagnosis",status:"done",period:"lastWeek",asOf,turns:[{turnId:"chat_before",question:"上周有多少进店？",answer:"该周观测值为零。"}]});
  expect(JSON.stringify(recovering)).not.toMatch(/INTERNAL INPUT|SECRET REASONING|ses_older|ds-private/);
  expect(paths.every(path=>path.startsWith("/api/sessions/ses_older/"))).toBe(true);
});

it("原生 MCP 地图工具读取当前轮授权，工作台收到地图依据并可在历史重开；轮次结束即失效",async()=>{
  const {POST:invokeMap}=await import("@/app/api/b1/map-tools/route");
  const original=fetch;
  const input={};
  let grant="";
  const rpc=async (access:string)=>{
    const res=await invokeMap(new Request("http://localhost/api/b1/map-tools",{method:"POST",
      headers:{"content-type":"application/json",accept:"application/json, text/event-stream","x-b1-map-access":access},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"investigate_store_area",arguments:input}})}));
    return (await res.json()).result as {isError?:boolean;content:{text:string}[]};
  };
  vi.stubGlobal("fetch",vi.fn(async(url:string,init:RequestInit)=>{
    if(new URL(url).pathname==="/api/console/chat"){
      const overlay=new Headers(init.headers).get("X-QwenPaw-Data-Mcp-Headers")!;
      grant=JSON.parse(overlay).b1_maps["X-B1-Map-Access"];
      expect(await rpc("0".repeat(64))).toMatchObject({isError:true});
      expect((await rpc(grant)).isError).not.toBe(true);
    }
    return original(url,init);
  }));
  eventBatches.push(events(message("map","已核对门店位置。"),{object:"response",status:"completed"}));
  const output=await read(await call({message:"门店位置怎么样？",asOf,location:{label:"门店实测坐标",longitude:0,latitude:0}}));
  const evidence=output.filter(e=>e.type==="evidence");
  expect(evidence).toHaveLength(1);
  expect(evidence[0].evidence).toMatchObject({kind:"map",center:{lng:0,lat:0}});
  expect((await storedDetail(session(output))).turns[0].fieldEvidence).toEqual([evidence[0].evidence]);
  expect(JSON.stringify(output)).not.toContain(grant);
  expect(await rpc(grant)).toMatchObject({isError:true});
});

it.each(["amap", "baidu"] as const)("首轮自然语言选址问题把登记地址和正式入口注入原生上下文，周边 MCP 直接复用入口（%s）",async(source)=>{
  const config = getShop(shop)!;
  const address = "示例区沿街楼一层";
  const pin = {lat:30.142,lng:120.265,label:"本店南门",crs:"gcj02" as const,source};
  saveShop(owner,shop,{...config,merchant:{...config.merchant,address,mapPin:pin}});
  vi.stubEnv("B1_AMAP_WEB_KEY","fixture");
  vi.stubEnv("B1_TENCENT_MAP_KEY","");
  vi.stubEnv("TENCENT_MAP_KEY","");
  const {POST:invokeMap} = await import("@/app/api/b1/map-tools/route");
  const providerRequests:URL[] = [];
  const original = fetch;
  const question = "我这家店的位置怎么样，要不要弄点引流";
  vi.stubGlobal("fetch",vi.fn(async(url:string,init:RequestInit)=>{
    const u = new URL(url);
    if (u.host==="restapi.amap.com") {
      providerRequests.push(u);
      return Response.json({status:"1",pois:[],count:"0"});
    }
    if (u.pathname==="/api/console/chat") {
      const prompt:string = JSON.parse(String(init.body)).text;
      expect(prompt).toContain("门店登记地址："+address);
      expect(prompt).toContain('"来源":"shop"');
      expect(prompt).toContain('"定位":'+JSON.stringify({lat:pin.lat,lng:pin.lng,crs:pin.crs}));
      expect(prompt).toContain(question);
      const overlay = new Headers(init.headers).get("X-QwenPaw-Data-Mcp-Headers")!;
      const token = JSON.parse(overlay).b1_maps["X-B1-Map-Access"];
      const response = await invokeMap(new Request("http://localhost/api/b1/map-tools",{method:"POST",
        headers:{"content-type":"application/json",accept:"application/json, text/event-stream","x-b1-map-access":token},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"investigate_store_area",arguments:{keyword:"餐饮"}}})}));
      expect((await response.json()).result.isError).not.toBe(true);
    }
    return original(url,init);
  }));
  eventBatches.push(events(message("m","门店入口已核实。"),{object:"response",status:"completed"}));
  const eventsOut=await read(await call({message:question,asOf}));
  const receipts=eventsOut.filter(event=>event.type==="evidence");
  expect(receipts[0].evidence).toMatchObject({status:"ready",center:{lat:pin.lat,lng:pin.lng,name:pin.label}});
  expect(providerRequests.map(url=>url.pathname)).toEqual(["/v5/place/around"]);
  expect(providerRequests[0].searchParams.get("location")).toBe("120.265000,30.142000");
});

it.each(["invalid","upload_failure","delete_offline"] as const)("首轮评价失败采用原请求的原生和本机归属清理（%s）",async(failure)=>{
  const original=fetch;
  const deletes:string[]=[];
  vi.stubGlobal("fetch",vi.fn(async (url:string,init:RequestInit)=>{
    const path=new URL(url).pathname;
    if(init.method==="DELETE"&&path==="/api/sessions/ses_native"){
      deletes.push(path);
      return new Response(null,{status:failure==="delete_offline"?503:204});
    }
    if(path.endsWith("/files/upload"))return new Response(null,{status:503});
    return original(url,init);
  }));
  const form=new FormData();
  form.append("file",new File([failure==="invalid"?"总数,金额\n12,36":"评价内容,评价ID\n样本原文,001"],"QA.csv"));
  form.append("payload",JSON.stringify({review:true,asOf,message:"测试评价数据"}));
  const res=await POST(new Request("https://example.test/api/merchant/shops/"+shop+"/diagnosis/chat",{
    method:"POST",headers:{cookie:"shop_manager="+key,origin:"https://example.test"},body:form,
  }),{params:Promise.resolve({id:shop})});
  expect(res.status).toBe(failure==="invalid"?422:502);
  expect(deletes).toEqual(["/api/sessions/ses_native"]);
  expect(requests.some(req=>req.path==="/api/console/chat")).toBe(false);
  const sessions=withShopDb(db=>db.prepare("SELECT m.status FROM b1_host_sessions s JOIN b1_history_meta m ON s.id=m.session WHERE owner=? AND shop=?").all(owner,shop));
  expect(sessions).toEqual(failure==="delete_offline"?[{status:"interrupted"}]:[]);
  if(failure!=="invalid"){
    withShopDb(db=>{
      expect(db.prepare("SELECT COUNT(*) n FROM b1_review_files").get()?.n).toBe(0);
      expect(db.prepare("SELECT COUNT(*) n FROM b1_review_rows").get()?.n).toBe(0);
    });
  }
});

it("首轮本店定位先按登记地址取得一次实际回执。新坐标只在位置追问发生变更时重取并回传原生回答", async()=>{
  vi.stubEnv("B1_AMAP_WEB_KEY","fixture");
  vi.stubEnv("B1_TENCENT_MAP_KEY","");
  vi.stubEnv("TENCENT_MAP_KEY","");
  const config=getShop(shop)!;
  const address="测试区步行街入口旁";
  saveShop(owner,shop,{...config,merchant:{...config.merchant,address}});
  const original=fetch, outgoing:URL[]=[];
  vi.stubGlobal("fetch",vi.fn(async(url:string,init:RequestInit)=>{
    const u=new URL(url);
    if(u.host==="restapi.amap.com"){
      outgoing.push(u);return Response.json({status:"1",geocodes:[{level:"道路",location:"120.260,30.144"}]});
    }
    return original(url,init);
  }));
  const askLocation=()=>events(tool("ask_user_question",{title:"核对门店位置",questions:[
    {question:"请标注门店入口或跳过",multiSelect:false,options:[{label:"标注入口"},{label:"跳过"}]},
  ]}));
  eventBatches.push(askLocation());
  const response = await read(await call({message:"我这家店的位置怎么样，要不要弄点引流",asOf})), sid=session(response);
  expect(response.at(-1)?.type).toBe("clarification");
  expect(response.filter(e=>e.type==="evidence").map(e=>e.evidence)).toMatchObject([{kind:"map",status:"needs_input",locationIssue:{code:"coarse",address}}]);
  const prompt=String(requests.find(r=>r.path==="/api/console/chat")?.body.text);
  expect(prompt).toContain("地图查询回执");
  expect(prompt).toContain('"code":"coarse"');
  expect(outgoing.map(u=>u.searchParams.get("address"))).toEqual([address]);
  eventBatches.push(askLocation());
  const location={label:"临街门店正门",longitude:120.263,latitude:30.142};
  const input={sessionId:sid,clarificationId:"call_native",message:"我已标注门店入口",answers:["标注入口"],location,asOf};
  const marked=await read(await call(input));
  expect(marked.filter(e=>e.type==="evidence").map(e=>e.evidence)).toMatchObject([{kind:"map",status:"ready",center:{name:location.label}}]);
  const firstAnswer=requests.find(r=>r.path.endsWith("/clarification/answer"))?.body;
  expect(JSON.stringify(firstAnswer)).toContain("地图查询回执");
  expect(JSON.stringify(firstAnswer)).toContain(location.label);
  eventBatches.push(events(message("m","已使用所选位置。"),{object:"response",status:"completed"}));
  expect((await read(await call(input))).some(e=>e.type==="evidence")).toBe(false);
  expect(outgoing).toHaveLength(1);
});

it("输入框的显式地图调查直接使用同一回执；本店名称或位置问题不会额外查一次",async()=>{
  vi.stubEnv("B1_AMAP_WEB_KEY","fixture");
  vi.stubEnv("B1_TENCENT_MAP_KEY","");
  vi.stubEnv("TENCENT_MAP_KEY","");
  const config=getShop(shop)!;
  saveShop(owner,shop,{...config,merchant:{...config.merchant,address:"测试市某街门店"}});
  const original=fetch, outgoing:URL[]=[];
  vi.stubGlobal("fetch",vi.fn(async(url:string,init:RequestInit)=>{
    const u=new URL(url);
    if(u.host==="restapi.amap.com"){
      outgoing.push(u);
      return Response.json(u.pathname.endsWith("/geo")
        ? {status:"1",geocodes:[{location:"120.265,30.142",level:"兴趣点"}]} : {status:"1",pois:[],count:"0"});
    }
    return original(url,init);
  }));
  eventBatches.push(events(message("m","已按选定范围核对公交。"),{object:"response",status:"completed"}));
  const response=await read(await call({message:"我这家店的位置怎么样",map:{keyword:"公交"},asOf}));
  expect(response.filter(e=>e.type==="evidence")).toHaveLength(1);
  expect(outgoing.map(u=>u.pathname)).toEqual(["/v3/geocode/geo","/v5/place/around"]);
});

it("草稿原件在新会话可重试，多个文件随同一轮提交，已选与正文采用的来源可区分",async()=>{
  const draftId=randomUUID();
  const first=await saveWorkspaceUpload(owner,shop,{draftId},new File(["渠道,数值\n门店,19"],"分渠道.csv"),"session",randomUUID());
  const second=await saveWorkspaceUpload(owner,shop,{draftId},new File(["现场描述"],"观察.txt"),"session",randomUUID());
  expect((await call({message:"核对数据",asOf,draftId,workspaceFileIds:[first.id,randomUUID()]})).status).toBe(404);
  expect(getWorkspaceAttachments(owner,shop,{draftId},[first.id])[0].bytes.toString()).toContain("19");
  eventBatches.push(events(message("m","门店 19，[渠道原表](#artifact:uploads/"+first.id+".csv)"),{object:"response",status:"completed"}));
  const output=await read(await call({message:"核对数据",asOf,draftId,workspaceFileIds:[first.id,second.id]}));
  const sid=session(output);
  expect(output[0]).toMatchObject({workspaceFileIds:[first.id,second.id]});
  const evidence=workspaceTurn(owner,shop,sid,"chat_native");
  expect(new Set(evidence.inputIds)).toEqual(new Set([first.id,second.id]));
  expect(evidence.sourceIds).toEqual([first.id]);
});

it("自定义指标按门店周期及单位落库，并拒绝相同指标跨单位覆盖",async()=>{
  const metric={label:"预约取消",unit:"笔",previous:6,current:10};
  const supplement={scope:"预约工作室",estimated:false,saveToShop:true,metrics:[metric]};
  eventBatches.push(events(message("m","已核对"),{object:"response",status:"completed"}));
  const sid=session(await read(await call({message:"按本店预约记录补数",asOf,supplement})));
  expect(readChatMeasures(readB1Evidence(getShop(shop)!,"week",new Date(asOf)))).toContainEqual(
    {scope:"预约工作室",label:"预约取消",unit:"笔",previous:6,current:10,estimated:false});
  expect((await call({message:"修改",asOf,sessionId:sid,supplement:{...supplement,metrics:[{...metric,unit:"人"}]}})).status).toBe(422);
});

it("纯保存只调用笔记服务，回执在落库后返回，混合诊断继续请求原生 Agent",async()=>{
  const write=vi.spyOn(operatingNotes,"captureRequestedNote").mockResolvedValue("已保存经营笔记《施工开始日期》（第 1 版）。");
  try {
    const output=await read(await call({message:"请保存为经营笔记：东门12月9日开始施工。只需保存这条笔记。",asOf}));
    expect(output.at(-1)).toMatchObject({type:"done",text:expect.stringContaining("第 1 版"),turnId:expect.stringMatching(/^note-/)});
    expect(requests.some(r=>r.path.includes("/console/chat") || r.path.includes("/events"))).toBe(false);
    expect(write).toHaveBeenCalledOnce();
    eventBatches.push(events(message("m","要结合预约时点核查。"),{object:"response",status:"completed"}));
    const next=await read(await call({message:"请记住今天的停业，并分析预约量下降的原因",asOf,sessionId:session(output)}));
    expect(requests.some(r=>r.path==="/api/console/chat")).toBe(true);
    expect(next.at(-1)).toMatchObject({type:"done",turnId:"chat_native"});
  } finally {write.mockRestore();}
});
it("笔记服务未确认保存时，纯笔记回合显示失败并保留历史",async()=>{
  const write=vi.spyOn(operatingNotes,"captureRequestedNote").mockRejectedValue(new Error("unavailable"));
  try {
    const result=await read(await call({message:"记下来：预约截止时间为下午五点。",asOf}));
    expect(result.at(-1)).toMatchObject({type:"error",text:expect.stringContaining("暂未保存")});
    expect(requests.some(r=>r.path==="/api/console/chat")).toBe(false);
    expect((await history(session(result))).status).toBe(200);
  } finally {write.mockRestore();}
});

it.each(["只根据附件回答：取消多少笔？","只分析这份预约工作室两周的完整记录。","仅用本轮选择的两份资料核对总量。"])("明确限定资料时不召回经营笔记：%s",async question=>{
  const recalled=vi.spyOn(operatingNotes,"recallOperatingNoteEvidence");
  try {
    const draftId=randomUUID();
    const item=await saveWorkspaceUpload(owner,shop,{draftId},new File(["预约数,取消数\\n10,2"],"预约.csv"),"session",randomUUID());
    eventBatches.push(events(message("m","2 笔。"),{object:"response",status:"completed"}));
    const output=await read(await call({message:question,asOf,draftId,workspaceFileIds:[item.id]}));
    expect(output.at(-1)).toMatchObject({type:"done"});
    expect(recalled).not.toHaveBeenCalled();
    expect(requests.find(r=>r.path==="/api/console/chat")?.body.text).toContain("经营者限定仅使用本轮选中的文件");
  } finally {recalled.mockRestore();}
});
