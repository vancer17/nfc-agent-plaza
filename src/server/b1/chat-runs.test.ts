// @vitest-environment node
import { createHash,randomUUID } from "node:crypto";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,beforeEach,expect,it,vi } from "vitest";
import { POST,GET } from "@/app/api/merchant/shops/[id]/diagnosis/chat/runs/route";
import { DELETE } from "@/app/api/merchant/shops/[id]/diagnosis/chat/runs/[runId]/route";
import { GET as eventsGET } from "@/app/api/merchant/shops/[id]/diagnosis/chat/runs/[runId]/events/route";
import { createShop,withShopDb } from "@/server/shops/store";
import { getWorkspaceItem,saveWorkspaceUpload } from "./workspace-store";
import { historyDetail } from "./history";
import { findRun } from "./chat-runs";
import { guardChatEvents } from "./chat-events-http";
import * as shopHttp from "@/server/shops/http";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

const cookie="7".repeat(64),owner=createHash("sha256").update(cookie).digest("hex");
let dir:string,shop:string,posts:number,stops:number,body:string;
let native:(url:URL,init:RequestInit)=>Promise<Response|undefined>;
const base="https://example.test";
const done=(seq:number)=>({sequence_number:seq,object:"response",status:"completed"});
const message=(seq:number,text:string)=>({sequence_number:seq,object:"message",type:"message",role:"assistant",id:"answer",status:"completed",content:[{type:"text",text}]});
function sse(...rows:object[]) {return new Response(rows.map(e=>"data: "+JSON.stringify(e)+"\n\n").join(""),{headers:{"Content-Type":"text/event-stream"}});}
function req(path:string,method="GET",data?:object,requestId=crypto.randomUUID(),origin=base,signal?:AbortSignal) {
  return new Request(base+path,{method,signal,headers:{Origin:origin,Cookie:"shop_manager="+cookie,"X-B1-Request-Id":requestId},
    ...(data?{body:JSON.stringify(data)}:{})});
}
const ctx=()=>({params:Promise.resolve({id:shop})});
const runCtx=(runId:string)=>({params:Promise.resolve({id:shop,runId})});
async function accept(data:object,requestId=crypto.randomUUID()) {
  const response=await POST(req("/runs","POST",data,requestId),ctx());
  expect(response.status).toBe(202);
  return response.json() as Promise<{runId:string;sessionId:string;status:string;question:string;createdAt:string;requestId:string}>;
}
async function finish(sessionId:string,status="done") {
  await vi.waitFor(()=>expect(findRun(owner,shop,"session",sessionId)?.status).toBe(status),{timeout:9000,interval:40});
}
async function replay(id:string,cursor=0) {
  const response=await eventsGET(req("/events?after="+cursor),runCtx(id));
  expect(response.status).toBe(200);
  return (await response.text()).split("\n\n").filter(e=>e.startsWith("id: ")).map(e=>({
    seq:Number(e.split("\n")[0].slice(4)), event:JSON.parse(e.split("\ndata: ")[1]),
  }));
}
beforeEach(()=>{
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  dir=mkdtempSync(join(tmpdir(),"b1-run-"));
  vi.stubEnv("SHOP_DATA_DIR",dir);
  shop=createShop(owner,{name:"资料空间测试",category:"hotel"}).merchant.id;
  vi.stubEnv("B1_HOST_SHOP_ID",shop);vi.stubEnv("B1_HOST_DATA_FILE",join(dir,"source.sqlite"));
  vi.stubEnv("B1_HOST_DATASOURCE_ID","source");vi.stubEnv("QWENPAW_DATA_API_TOKEN","test");
  posts=stops=0;body=""; native=async()=>undefined;
  vi.stubGlobal("fetch",async (url:string,init:RequestInit)=>{
    const u=new URL(url);
    if(u.pathname==="/api/console/chat") {posts++;body=JSON.parse(String(init.body)).text;}
    if(u.pathname.endsWith("/chat/stop")) stops++;
    const special=await native(u,init);
    if(special) return special;
    if(u.pathname==="/api/sessions") return Response.json({session:{id:"ses"}});
    if(u.pathname==="/api/console/chat") return Response.json({chat:{id:"native-"+posts}});
    if(u.pathname.endsWith("/artifacts")) return Response.json({artifacts:[]});
    if(u.pathname.endsWith("/events")) return sse(message(1,"已核对原始数据"),done(2));
    if(u.pathname.endsWith("/chat/stop")) return Response.json({chat:{id:"native-"+posts,session_id:"ses",status:"canceled"}});
    if(u.pathname.endsWith("/clarification/answer")) return Response.json({});
    if(u.pathname.endsWith("/files/upload")) return Response.json({path:"uploads/"+((init.body as FormData).get("file") as File).name});
    throw Error("unexpected endpoint "+u.pathname);
  });
});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});});

it("设备退出后，既有诊断流不会继续向该设备发送结果", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(5000);
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const response = guardChatEvents(req("/events"), new Response(readable));
  const reader = response.body!.getReader();
  const first = reader.read();
  await writer.write(new Uint8Array([1]));
  expect((await first).value).toEqual(new Uint8Array([1]));
  clock.mockReturnValue(7000);
  vi.spyOn(shopHttp, "shopIdentity").mockImplementation(() => { throw new shopHttp.ShopError(401, "已退出"); });
  const next = reader.read();
  await writer.write(new Uint8Array([2]));
  expect((await next).done).toBe(true);
});

it("慢 Host 在 202 后启动；断开订阅继续执行，按序回放；重复提交和同措辞的下一轮可区分",async()=>{
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  native=async u=>{if(u.pathname==="/api/sessions") await held;return undefined;};
  const requestId=crypto.randomUUID(), payload={message:"经营数据如何？"};
  const run=await accept(payload,requestId);
  expect(run.status).toBe("accepted");
  expect(run.createdAt).toMatch(/^\d{4}-/);
  expect(await accept(payload,requestId)).toMatchObject({runId:run.runId});
  expect((await POST(req("/runs","POST",{message:"不同"},requestId),ctx())).status).toBe(409);
  const first=await eventsGET(req("/events"),runCtx(run.runId)),reader=first.body!.getReader();
  await reader.read();
  await reader.cancel();
  const history=await historyDetail(owner,shop,run.sessionId,new AbortController().signal);
  expect(history.turns).toMatchObject([{question:payload.message,requestId,runId:run.runId}]);
  expect(history.status).toBe("running");
  release();
  await finish(run.sessionId);
  const events=await replay(run.runId);
  expect(events.map(e=>e.seq)).toEqual(events.map((_,i)=>i+1));
  expect(events.findIndex(e=>e.event.type==="answer")).toBeLessThan(events.findIndex(e=>e.event.type==="done"));
  expect(events.at(-1)?.event).toMatchObject({type:"done",text:"已核对原始数据"});
  expect(await replay(run.runId,events.at(-1)!.seq-1)).toEqual(events.slice(-1));
  const next=await accept({...payload,sessionId:run.sessionId});
  await finish(next.sessionId);
  expect(next.runId).not.toBe(run.runId);expect(posts).toBe(2);expect(stops).toBe(0);
});
it("明确停止运行调用原生停止；跨来源停止、跨门店和非法游标被拒绝",async()=>{
  native=async (u,init)=>{
    if(!u.pathname.endsWith("/events")) return;
    return new Response(new ReadableStream({start(out){init.signal!.addEventListener("abort",()=>out.error(Error("aborted")),{once:true});}}),
      {headers:{"Content-Type":"text/event-stream"}});
  };
  const run=await accept({message:"看下数据"});
  await vi.waitFor(()=>expect(findRun(owner,shop,"session",run.sessionId)?.turnId).toBe("native-1"));
  expect((await DELETE(req("/run","DELETE",undefined,crypto.randomUUID(),"https://other.example"),runCtx(run.runId))).status).toBe(403);
  expect((await eventsGET(req("/events?after=-1"),runCtx(run.runId))).status).toBe(400);
  const other=createShop(owner,{name:"第二门店",category:"hotel"}).merchant.id;
  expect((await eventsGET(req("/events"),{params:Promise.resolve({id:other,runId:run.runId})})).status).toBe(404);
  const stop=await DELETE(req("/run","DELETE"),runCtx(run.runId));
  expect((await stop.json()).status).toBe("stopping");
  await finish(run.sessionId,"stopped");
  expect(stops).toBe(1);
  expect((await historyDetail(owner,shop,run.sessionId,new AbortController().signal)).turns.at(-1)?.error).toBe("已停止本轮诊断。");
  expect((await replay(run.runId)).at(-1)?.event).toMatchObject({type:"error",code:"user_stopped"});
});
it("原生 POST 已落库但应答丢失时按快照找回相同任务，事件流断开后续读，无重复模型调用",async()=>{
  let subscriptions=0,snapshots=0;
  native=async u=>{
    if(u.pathname==="/api/console/chat") throw Error("lost response");
    if(u.pathname.endsWith("/snapshot")){
      snapshots++;return Response.json({session:{id:"ses",datasource_id:"source"},chats:[{id:"recovered",session_id:"ses",user_input:body}]});
    }
    if(u.pathname.endsWith("/events")){
      subscriptions++;
      if(subscriptions===1) return sse(message(3,"恢复的结论"));
      expect(u.searchParams.get("after_sequence_number")).toBe("3");
      return sse(done(4));
    }
  };
  const run=await accept({message:"分析已收到的资料"});
  await finish(run.sessionId);
  expect(snapshots).toBe(1);expect(posts).toBe(1);expect(subscriptions).toBe(2);expect(stops).toBe(0);
  expect((await replay(run.runId)).at(-1)?.event).toMatchObject({type:"done",text:"恢复的结论",turnId:"recovered"});
});
it("草稿附件在受理时已迁入会话，并能从历史和运行状态读取同一引用",async()=>{
  const draftId=randomUUID();
  const file=await saveWorkspaceUpload(owner,shop,{draftId},new File(["a,b\n1,2\n"],"现场记录.csv",{type:"text/csv"}),"session",randomUUID());
  const run=await accept({message:"请查看本次所附资料。",attachmentsOnly:true,workspaceFileIds:[file.id],draftId});
  expect(getWorkspaceItem(owner,shop,{sessionId:run.sessionId},file.id).id).toBe(file.id);
  const lookup=await GET(req("/runs?requestId="+run.requestId),ctx());
  expect((await lookup.json()).run).toMatchObject({attachmentsOnly:true,workspaceFileIds:[file.id],sessionId:run.sessionId});
  await finish(run.sessionId);
  const history=await historyDetail(owner,shop,run.sessionId,new AbortController().signal);
  expect(history.turns.at(-1)).toMatchObject({attachmentsOnly:true,workspaceFileIds:[file.id]});
});
it("等待追问后可在原会话补充，恢复原生游标且历史保留两次提交",async()=>{
  let subscribed=0,answered=0;
  native=async u=>{
    if(u.pathname.endsWith("/clarification/answer")) answered++;
    if(!u.pathname.endsWith("/events")) return;
    if(subscribed++===0) return sse({sequence_number:5,object:"message",role:"assistant",type:"plugin_call",status:"completed",content:[{type:"data",
      data:{name:"ask_user_question",call_id:"clarify",arguments:JSON.stringify({title:"请选择",questions:[{question:"哪个时段？",multiSelect:false,options:[{label:"下午"}]}]})}}]});
    expect(u.searchParams.get("after_sequence_number")).toBe("5");
    return sse(message(6,"已核对下午的数据"),done(7));
  };
  const run=await accept({message:"核对数据"});
  await finish(run.sessionId,"waiting");
  const wrong=await accept({sessionId:run.sessionId,clarificationId:"outdated",message:"错误追问"});
  await finish(run.sessionId,"failed");
  expect((await replay(wrong.runId)).at(-1)?.event.retryClarificationId).toBe("clarify");
  const reply=await accept({sessionId:run.sessionId,clarificationId:"clarify",message:"下午",answers:["下午"]});
  await finish(run.sessionId);
  expect(reply.runId).not.toBe(run.runId);expect(posts).toBe(1);expect(answered).toBe(1);
  expect(withShopDb(db=>db.prepare("SELECT count(*) n FROM b1_history_turns WHERE session=?").get(run.sessionId)?.n)).toBe(3);
});

it("跨店受理、恢复、历史和事件仅使用服务端确认的门店集合，撤权或成员变化后拒绝旧请求", async () => {
  const {groupPageScope} = await import("./group-scope");
  const {GET: history, PATCH: manage} = await import("@/app/api/merchant/diagnosis/chat/history/route");
  const {GET: lookup, POST: submit} = await import("@/app/api/merchant/diagnosis/chat/runs/route");
  const {GET: events} = await import("@/app/api/merchant/diagnosis/chat/runs/[runId]/events/route");
  const other = createShop(owner,{name:"第二家",category:"hotel"}).merchant.id;
  createShop("other-merchant",{name:"无关门店",category:"hotel"});
  const stores = [{id:shop},{id:other}];
  const {clientKey} = groupPageScope(owner,stores);
  vi.stubEnv("B1_HOST_BINDINGS",JSON.stringify({groups:{[clientKey]:{
    datasourceId:"group",dataFile:join(dir,"group.sqlite"),
  }}}));
  expect(groupPageScope(owner,stores.reverse())).toEqual({clientKey,chatEnabled:true});
  const path = "/runs?scopeKey="+clientKey;
  const input = {message:"比较各门店本周客流"};
  for(const query of ["", "?scopeKey=missing", "?scopeKey="+clientKey+"&shop="+other, "?scopeKey="+clientKey+"&scopeKey="+clientKey]) {
    expect((await submit(req("/runs"+query,"POST",input))).status).toBeGreaterThanOrEqual(400);
  }
  expect((await submit(req(path,"POST",{...input,draftId:randomUUID()}))).status).toBe(422);
  const sources:string[]=[];
  native=async (url,init)=>{
    if(["/api/console/chat","/api/sessions"].includes(url.pathname)) sources.push(JSON.parse(String(init.body)).datasource_id);
    return undefined;
  };
  const requestId=crypto.randomUUID();
  const result=await submit(req(path,"POST",input,requestId));
  expect(result.status).toBe(202);
  const run=await result.json();
  const response=await events(req(path),{params:Promise.resolve({runId:run.runId})});
  expect(await response.text()).toContain('"type":"done"');
  expect(sources).toEqual(["group","group"]);
  expect(body).toContain("范围共 2 家");
  expect(body).toContain("b1_store");
  expect(body).not.toContain("zone_occupancy_5m");
  expect(await (await lookup(req(path+"&requestId="+requestId))).json()).toMatchObject({run:{status:"done",runId:run.runId}});
  const detail=path+"&sessionId="+run.sessionId;
  expect((await history(req(detail))).status).toBe(200);
  expect((await manage(req(path,"PATCH",{sessionId:run.sessionId,action:"pin"}))).status).toBe(200);
  for(const id of [shop,other]) {
    expect(findRun(owner,id,"session",run.sessionId)).toBeNull();
    await expect(historyDetail(owner,id,run.sessionId,new AbortController().signal)).rejects.toMatchObject({status:404});
  }
  expect((await eventsGET(req("/events"),runCtx(run.runId))).status).toBe(404);
  expect((await POST(req("/runs","POST",{...input,sessionId:run.sessionId}),ctx())).status).toBe(404);
  createShop(owner,{name:"新增门店",category:"hotel"});
  expect((await history(req(detail))).status).toBe(409);
  expect((await lookup(req(detail))).status).toBe(409);
  expect((await submit(req(path,"POST",input))).status).toBe(409);
  expect(posts).toBe(1);
});

it("动态开店后原地址失效，新集合可自动沿用经营者专用数据源，绝不混入外店或前一次会话",async()=>{
  const {ownerGroupKey}=await import("./group-snapshot");
  const {groupPageScope}=await import("./group-scope");
  const {POST:submit}=await import("@/app/api/merchant/diagnosis/chat/runs/route");
  const {GET:events}=await import("@/app/api/merchant/diagnosis/chat/runs/[runId]/events/route");
  const {GET:history}=await import("@/app/api/merchant/diagnosis/chat/history/route");
  const {DatabaseSync}=await import("node:sqlite");
  const file=join(dir,"dynamic.sqlite");
  vi.stubEnv("B1_HOST_BINDINGS",JSON.stringify({groups:{[ownerGroupKey(owner)]:{datasourceId:"owner-source",dataFile:file}}}));
  const stores=[{id:shop}];
  const requestId=crypto.randomUUID();
  async function ask(){
    const scope=groupPageScope(owner,stores);
    expect(scope.chatEnabled).toBe(true);
    const url="/runs?scopeKey="+scope.clientKey;
    const answer=await submit(req(url,"POST",{message:"客流数据",asOf:"2026-04-21T04:58:59.000Z"},requestId));
    expect(answer.status).toBe(202);
    const run=await answer.json();
    const result=await events(req(url),{params:Promise.resolve({runId:run.runId})});
    expect(await result.text()).toContain('"type":"done"');
    expect(body).toContain("b1_store");
    return {url,id:run.sessionId};
  }
  const first=await ask();
  const other=createShop(owner,{name:"分店",category:"hotel"}).merchant.id;
  stores.push({id:other});
  createShop("different",{name:"不可见",category:"hotel"});
  expect((await history(req(first.url))).status).toBe(409);
  const next=await ask();
  expect(next.id).not.toEqual(first.id);
  expect((await history(req(next.url+"&sessionId="+first.id))).status).toBe(404);
  const snapshot=new DatabaseSync(file,{readOnly:true});
  try{
    const ids=snapshot.prepare("SELECT shop_id FROM store_profile ORDER BY shop_id").all().map(x=>x.shop_id);
    expect(ids).toEqual([shop,other].sort());
  }finally{snapshot.close();}
});
