// @vitest-environment node
/** 以临时门店库和真实诊断路由验证运行、工具授权及恢复，仅替换外部 Host 通信。 */
import { createHash,randomUUID } from "node:crypto";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach,beforeEach,expect,it,vi } from "vitest";
import { z } from "zod";
import { POST as submitGroup } from "@/app/api/merchant/diagnosis/chat/runs/route";
import { DELETE as stopGroup } from "@/app/api/merchant/diagnosis/chat/runs/[runId]/route";
import { GET as groupEvents } from "@/app/api/merchant/diagnosis/chat/runs/[runId]/events/route";
import { POST as storePost } from "@/app/api/b1/store-tools/route";
import { POST as mapPost } from "@/app/api/b1/map-tools/route";
import { POST,GET } from "@/app/api/merchant/shops/[id]/diagnosis/chat/runs/route";
import { DELETE } from "@/app/api/merchant/shops/[id]/diagnosis/chat/runs/[runId]/route";
import { GET as eventsGET } from "@/app/api/merchant/shops/[id]/diagnosis/chat/runs/[runId]/events/route";
import { createShop,saveShop,withShopDb } from "@/server/shops/store";
import { getWorkspaceItem,saveWorkspaceUpload } from "./workspace-store";
import { historyDetail } from "./history";
import { findRun } from "./chat-runs";
import { guardChatEvents } from "./chat-events-http";
import { groupPageScope } from "./group-scope";
import { storeToolHeader, storeToolServer } from "./store-access";
import { storeOverview } from "./store-tools";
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
/** 从发往 Host 的真实请求取出服务清单和经营凭证，测试断言只使用服务名和调用结果。 */
function dispatchedTools(init: RequestInit): { servers: string[]; token: string | null } {
  const raw = new Headers(init.headers).get("X-QwenPaw-Data-Mcp-Headers");
  const headers = z.record(z.string(), z.record(z.string(), z.string())).parse(JSON.parse(raw ?? "{}"));
  return { servers: Object.keys(headers), token: new Headers(headers[storeToolServer]).get(storeToolHeader) };
}

it("原生 POST 回执丢失后在原租约内对账，凭证仍可查数，断线续读无重复模型调用",
  /** 首次快照未同步、后续找回唯一请求时，验证原生任务仍可读取本轮授权的经营数据。 */
  async (): Promise<void> => {
    let subscriptions = 0, snapshots = 0, token: string | null = null, overview = "";
    /** 模拟 Host 已受理请求且回执丢失，延迟提供快照，随后从实际经营工具读数。 */
    native = async (u: URL, init: RequestInit): Promise<Response | undefined> => {
      if (u.pathname === "/api/console/chat") {
        token = dispatchedTools(init).token;
        throw Error("lost response");
      }
      if (u.pathname.endsWith("/snapshot")) {
        const chats = ++snapshots === 1 ? [] : [{ id: "recovered", session_id: "ses", user_input: body }];
        return Response.json({ session: { id: "ses", datasource_id: "source" }, chats });
      }
      if (u.pathname.endsWith("/events")) {
        if (++subscriptions === 1) {
          overview = storeOverview(token);
          return sse(message(3, "恢复的结论"));
        }
        expect(u.searchParams.get("after_sequence_number")).toBe("3");
        return sse(done(4));
      }
    };
    const run = await accept({ message: "分析已收到的资料" });
    await finish(run.sessionId);
    expect(overview).toContain("资料空间测试");
    expect(snapshots).toBe(2);
    expect(posts).toBe(1);
    expect(subscriptions).toBe(2);
    expect(stops).toBe(0);
    expect((await replay(run.runId)).at(-1)?.event).toMatchObject({ type: "done", text: "恢复的结论", turnId: "recovered" });
  },
);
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

/** 截住真实派发后的上游事件，供测试在运行中请求工具。凭证明文只用于发起调用。 */
async function pauseGroup(): Promise<{
  path: string; runId: string; sessionId: string; servers: string[]; token: string | null;
  upstream: PromiseWithResolvers<Response>; events: Promise<string>;
}> {
  const other = createShop(owner, { name: "第二家", category: "hotel" });
  other.merchant.address = "不公开的示例地址";
  saveShop(owner, other.merchant.id, other);
  createShop("other-merchant", { name: "无关门店", category: "hotel" });
  const { clientKey } = groupPageScope(owner, [{ id: shop }, other.merchant]);
  vi.stubEnv("B1_HOST_BINDINGS", JSON.stringify({ groups: {
    [clientKey]: { datasourceId: "group", dataFile: join(dir, "group.sqlite") },
  } }));
  const path = "/runs?scopeKey=" + clientKey;
  const upstream = Promise.withResolvers<Response>();
  let token: string | null = null, servers: string[] = [], reading = false;
  /** 只从实际分析请求读取 Host 携带的服务及凭证，暂停上游事件直到用例放行或取消。 */
  native = async (url: URL, init: RequestInit): Promise<Response | undefined> => {
    if (url.pathname === "/api/console/chat") {
      ({ servers, token } = dispatchedTools(init));
    }
    if (url.pathname.endsWith("/events")) {
      reading = true;
      init.signal?.addEventListener("abort",
        /** 将工作台对上游的取消传递给等待中的事件请求。 */
        (): void => upstream.reject(new Error("已取消")),
        { once: true },
      );
      return upstream.promise;
    }
  };
  const response = await submitGroup(req(path, "POST", { message: "比较各店经营情况" }));
  expect(response.status).toBe(202);
  const run = z.object({ runId: z.uuid(), sessionId: z.uuid() }).parse(await response.json());
  const stream = await groupEvents(req(path), { params: Promise.resolve(run) });
  const events = stream.text();
  await vi.waitFor(
    /** 等待上游进入事件订阅阶段，此时派发已落库，租约仍生效。 */
    (): void => { expect(reading).toBe(true); },
    { timeout: 9000, interval: 40 },
  );
  return { path, ...run, token, servers, upstream, events };
}

/** 将同一经营凭证交给真实只读或地图服务，返回 MCP 的拒绝标志和首条业务回执。 */
async function callWithStoreToken(
  token: string | null, name: string, service: "store" | "map",
): Promise<{ isError?: boolean; content: { text: string }[] }> {
  const post = service === "store" ? storePost : mapPost;
  const header = service === "store" ? storeToolHeader : "X-B1-Map-Access";
  const response = await post(new Request(base + "/api/b1/" + service + "-tools", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", [header]: token ?? "" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
  }));
  const reply = z.object({ isError: z.boolean().optional(), content: z.array(z.object({ text: z.string() })) });
  return z.object({ result: reply }).parse(await response.json()).result;
}

it("跨店实际派发仅授权两家门店的只读经营汇总，地图、资料、补录及完成后重放均拒绝",
  /** 检查 Host 所获凭证的真实调用结果及拒绝边界，不输出凭证明文。 */
  async (): Promise<void> => {
    const run = await pauseGroup();
    try {
      expect(run.servers).toEqual([storeToolServer]);
      const result = await callWithStoreToken(run.token, "get_store_overview", "store");
      expect(result.isError).not.toBe(true);
      const text = result.content[0].text;
      const overview = z.object({ data: z.object({ 门店: z.array(z.object({ 门店: z.string() })) }) }).parse(JSON.parse(text));
      const names: string[] = [];
      for (const item of overview.data.门店) names.push(item.门店);
      expect(names.sort()).toEqual(["资料空间测试", "第二家"].sort());
      expect(text).not.toMatch(/无关门店|不公开的示例地址/);
      for (const name of ["investigate_store_area", "search_workspace"]) {
        expect((await callWithStoreToken(run.token, name, "map")).isError).toBe(true);
      }
      const write = req(run.path, "POST", { message: "保存经营补录", supplement: {
        scope: "全店", estimated: false, saveToShop: true, metrics: [{ metric: "orders", current: 10 }],
      } });
      write.headers.set(storeToolHeader, run.token ?? "");
      expect((await submitGroup(write)).status).toBe(422);
    } finally {
      run.upstream.resolve(sse(message(1, "已核对"), done(2)));
      await run.events;
    }
    expect(await run.events).toContain('"type":"done"');
    expect((await callWithStoreToken(run.token, "get_store_overview", "store")).isError).toBe(true);
  },
);

it("跨店派发后会话到期、执行租约过期、工作进程更换及门店变更均阻断旧授权",
  /** 逐项改变真实业务库内的授权条件，恢复各项以隔离拒绝原因，并让原运行正常收尾。 */
  async (): Promise<void> => {
    const run = await pauseGroup();
    /** 以原始凭证重新查询，覆盖每次读取的权限复核。 */
    const read = (): string => storeOverview(run.token);
    try {
      expect(read()).toContain("第二家");
      withShopDb(
        /** 短时修改单个授权事实，验证工具拒绝后还原，避免试验相互干扰。 */
        (db: DatabaseSync): void => {
          const worker = db.prepare("SELECT until_ms,ticket FROM b1_chat_runs WHERE id=?").get(run.runId);
          const session = db.prepare("SELECT until_ms FROM b1_host_sessions WHERE id=?").get(run.sessionId);
          if (!worker || !session) throw new Error("缺少测试运行或会话");
          const expireSession = db.prepare("UPDATE b1_host_sessions SET until_ms=? WHERE id=?");
          const expireWorker = db.prepare("UPDATE b1_chat_runs SET until_ms=?,ticket=? WHERE id=?");
          const changeOwner = db.prepare("UPDATE shops SET owner=? WHERE id=?");
          try {
            expireSession.run(0, run.sessionId);
            expect(read).toThrow(expect.objectContaining({ status: 403 }));
            expireSession.run(session.until_ms, run.sessionId);
            expireWorker.run(0, worker.ticket, run.runId);
            expect(read).toThrow(expect.objectContaining({ status: 403 }));
            expireWorker.run(worker.until_ms, randomUUID(), run.runId);
            expect(read).toThrow(expect.objectContaining({ status: 403 }));
            expireWorker.run(worker.until_ms, worker.ticket, run.runId);
            expect(read()).toContain("第二家");
            changeOwner.run("other-merchant", shop);
            expect(read).toThrow(expect.objectContaining({ status: 409 }));
          } finally {
            changeOwner.run(owner, shop);
            expireSession.run(session.until_ms, run.sessionId);
            expireWorker.run(worker.until_ms, worker.ticket, run.runId);
          }
        },
      );
    } finally {
      run.upstream.resolve(sse(message(1, "已结束"), done(2)));
      await run.events;
    }
  },
);

it("跨店停止请求提交后立即撤权，不等待 Host 的取消回执",
  /** 保持上游停止响应未决，检查工作台已进入停止状态且原凭证立即失效。 */
  async (): Promise<void> => {
    const run = await pauseGroup();
    const stopped = Promise.withResolvers<Response>();
    /** 仅拦截已派发任务的原生停止请求，模拟延迟确认。 */
    native = async (url: URL): Promise<Response | undefined> => {
      if (url.pathname.endsWith("/chat/stop")) return stopped.promise;
    };
    try {
      expect(storeOverview(run.token)).toContain("第二家");
      const response = await stopGroup(req(run.path, "DELETE"), { params: Promise.resolve({ runId: run.runId }) });
      expect(await response.json()).toMatchObject({ status: "stopping" });
      expect((await callWithStoreToken(run.token, "get_store_overview", "store")).isError).toBe(true);
    } finally {
      stopped.resolve(Response.json({ chat: { id: "native-1", session_id: "ses", status: "canceled" } }));
      if (!stops) run.upstream.resolve(sse(message(1, "已结束"), done(2)));
      await run.events;
    }
    expect(await run.events).toContain('"user_stopped"');
  },
);

it("跨店追问等待时暂停授权，原生任务续答时可读，结束后旧凭证失效",
  /** 复用实际派发时的凭证，检查等待、续答及下一次独立派发之间的访问边界。 */
  async (): Promise<void> => {
    const run = await pauseGroup();
    run.upstream.resolve(sse({
      sequence_number: 1, object: "message", type: "plugin_call", role: "assistant", status: "completed",
      content: [{ type: "data", data: { name: "ask_user_question", call_id: "period", arguments: JSON.stringify({
        title: "选择时段", questions: [{ question: "哪个时段？", multiSelect: false, options: [{ label: "下午" }] }],
      }) } }],
    }));
    expect(await run.events).toContain('"type":"clarification"');
    /** 原生任务持有的旧凭证只在有效的续答租约期间可读。 */
    const read = (): string => storeOverview(run.token);
    expect(read).toThrow(expect.objectContaining({ status: 403 }));
    let resumed = "", denied = false;
    /** 模拟 Host 在收到追问回答后使用同一凭证，在下一轮独立请求中尝试重放。 */
    native = async (url: URL): Promise<Response | undefined> => {
      if (url.pathname.endsWith("/clarification/answer")) resumed = read();
      if (url.pathname === "/api/console/chat") {
        denied = (await callWithStoreToken(run.token, "get_store_overview", "store")).isError === true;
      }
      if (url.pathname.endsWith("/events")) return sse(message(2, "已核对"), done(3));
    };
    for (const input of [{ message: "下午", clarificationId: "period", answers: ["下午"] }, { message: "再看本周" }]) {
      const response = await submitGroup(req(run.path, "POST", { sessionId: run.sessionId, ...input }));
      expect(response.status).toBe(202);
      const next = z.object({ runId: z.uuid() }).parse(await response.json());
      const stream = await groupEvents(req(run.path), { params: Promise.resolve(next) });
      expect(await stream.text()).toContain('"type":"done"');
      expect(read).toThrow(expect.objectContaining({ status: 403 }));
    }
    expect(resumed).toContain("第二家");
    expect(denied).toBe(true);
  },
);
