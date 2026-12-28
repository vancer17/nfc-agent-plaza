// @vitest-environment node
/** 使用实际 SQLite、HTTP 路由及 Host 文件回执验证资料作用域、版本和原生工具租约。 */
import { createHash,randomUUID } from "node:crypto";
import { mkdtempSync,rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { writeChat } from "./chat-store";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach,afterEach,expect,it,vi } from "vitest";
import ExcelJS from "exceljs";
import { POST as mcpPost } from "@/app/api/b1/map-tools/route";
import { GET,POST,PATCH } from "@/app/api/merchant/shops/[id]/diagnosis/workspace/route";
import { GET as artifactRoute } from "@/app/api/merchant/shops/[id]/diagnosis/chat/artifact/route";
import { GET as reportRoute } from "@/app/api/merchant/shops/[id]/diagnosis/chat/report/route";
import { createShop,withShopDb } from "@/server/shops/store";
import { claimThread,createThread,discardNewThread,releaseThread,transaction } from "./host-chat-store";
import { mapFromNative,openMapAccess,resumedWorkspaceRestriction } from "./field-investigation";
import { historyDetail } from "./history";
import { captureWorkspaceTurn,workspaceTurn } from "./workspace-artifacts";
import { searchNativeWorkspace,openNativeWorkspaceFile } from "./workspace-host";
import { bindWorkspaceDraft,getWorkspaceAttachments,getWorkspaceItem,bindRunFiles,linkWorkspaceRecall,listWorkspace,purgeWorkspaceSession,
  releaseWorkspaceDraft,saveWorkspaceNote,saveWorkspaceUpload,shareWorkspaceItem } from "./workspace-store";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

const cookie="b".repeat(64),owner=createHash("sha256").update(cookie).digest("hex");
let root:string,shop:string;
beforeEach(()=>{
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  root=mkdtempSync(join(tmpdir(),"b1-workspace-"));vi.stubEnv("SHOP_DATA_DIR",root);
  shop=createShop(owner,{name:"工作区测试",category:"hotel"}).merchant.id;
  vi.stubEnv("B1_HOST_SHOP_ID",shop);vi.stubEnv("B1_HOST_DATASOURCE_ID","workspace-ds");vi.stubEnv("QWENPAW_DATA_API_TOKEN","test");
});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true});});
function makeSession(){ return createThread({owner,shop,datasource:"workspace-ds",period:"week"},"native-"+randomUUID());}
function req(url:string,form?:FormData) {
  const headers={Cookie:"shop_manager="+cookie,Origin:"https://example.test"};
  return new Request("https://example.test"+url,{method:form?"POST":"GET",headers,body:form});
}
const context=()=>({params:Promise.resolve({id:shop})});
it("HTTP 原件保留多张表；同文件操作可重试，未采用的草稿可恢复",async()=>{
  const workbook=new ExcelJS.Workbook();
  workbook.addWorksheet("预约").addRow(["本月"]);workbook.addWorksheet("退款").addRow(["第二张的准确值",130]);
  const raw=await workbook.xlsx.writeBuffer();
  const file=new File([new Uint8Array(raw)],"商户原件.xlsx"),draftId=randomUUID(),requestId=randomUUID();
  const form=new FormData();form.append("file",file);form.append("draftId",draftId);form.append("requestId",requestId);
  const response=await POST(req("/workspace",form),context());expect(response.status).toBe(201);
  const {item}=await response.json();
  const again=await POST(req("/workspace",form),context());expect((await again.json()).item.id).toBe(item.id);
  const preview=await GET(req(item.url),context());expect(await preview.text()).toContain("第二张的准确值");
  const download=await GET(req(item.downloadUrl),context());expect(Buffer.from(await download.arrayBuffer())).toEqual(Buffer.from(raw));
  expect(()=>getWorkspaceItem(owner,shop,{draftId:randomUUID()},item.id)).toThrow();
  const otherShop=createShop(owner,{name:"门店二",category:"hotel"}).merchant.id;
  expect(()=>getWorkspaceItem(owner,otherShop,{draftId},item.id)).toThrow();
  const session=makeSession();bindWorkspaceDraft(owner,shop,draftId,session.id);
  expect(listWorkspace(owner,shop,{sessionId:session.id},"session")).toHaveLength(1);
  expect(()=>getWorkspaceItem(owner,shop,{draftId},item.id)).toThrow();
  discardNewThread(session,owner,shop);releaseWorkspaceDraft(owner,shop,draftId,session.id);
  expect(getWorkspaceItem(owner,shop,{draftId},item.id).id).toBe(item.id);
  const next=makeSession();bindWorkspaceDraft(owner,shop,draftId,next.id);
  shareWorkspaceItem(owner,shop,{sessionId:next.id},item.id);
  expect(getWorkspaceItem(owner,shop,{},item.id).scope).toBe("shop");
});
it("门店笔记的新版取代列表项，旧版本仍可回读；租约不允许另会话的原件",async()=>{
  const a=makeSession(),b=makeSession();
  const first=saveWorkspaceNote(owner,shop,{noteId:"note-correct",revision:1,title:"施工记录",markdown:"店主初步估算"});
  const second=saveWorkspaceNote(owner,shop,{noteId:"note-correct",revision:2,title:"施工记录",markdown:"店主更正为周三开工"});
  const original=await saveWorkspaceUpload(owner,shop,{sessionId:a.id},new File(["secret"],"私有.txt"),"session",randomUUID());
  expect(listWorkspace(owner,shop,{sessionId:b.id},"all").map(x=>x.id)).toEqual([second.id]);
  expect(getWorkspaceAttachments(owner,shop,{},[first.id])[0].bytes.toString()).toContain("估算");
  const headers=openMapAccess(b,false,"保存口径");
  const access=JSON.parse(headers["X-QwenPaw-Data-Mcp-Headers"]).b1_maps["X-B1-Map-Access"] as string;
  expect(searchNativeWorkspace(access,"周三").items.map(x=>x.id)).toEqual([second.id]);
  await expect(openNativeWorkspaceFile(access,original.id,new AbortController().signal)).rejects.toThrow();
  const net=vi.fn(async(_url:string,init?:RequestInit)=>{
    const f=(init?.body as FormData).get("file") as File;expect(await f.text()).toContain("更正为周三");
    return Response.json({path:"uploads/"+f.name});
  });vi.stubGlobal("fetch",net);
  const opened=await openNativeWorkspaceFile(access,second.id,new AbortController().signal);
  expect(opened.path).toBe("uploads/"+second.id+".md");expect(net.mock.calls[0][0]).toContain(b.upstream);
  releaseThread(b);expect(()=>searchNativeWorkspace(access,"")).toThrow();
});
it("同名后轮覆写不会更改旧报告；只分享成果时可在删除会话后按该报告查看相关明细",async()=>{
  const thread=makeSession(),signal=new AbortController().signal;
  const data="data/processed/appointments.csv",report="reports/report.html";
  const manifest=[{path:report,chat_id:"turn1",id:"html-1",updated_at:"2026-12-01"},{path:data,chat_id:"turn1",id:"table-1",updated_at:"2026-12-01"}];
  const net=vi.fn(async(url:string)=>{
    if(url.endsWith("artifacts"))return Response.json({artifacts:manifest});
    return new Response(new URL(url).searchParams.get("path")===report?"<p>首次报告</p>":"scope,orders\n周末,13");
  });vi.stubGlobal("fetch",net);
  const input=await saveWorkspaceUpload(owner,shop,{sessionId:thread.id},new File(["raw"],"预约明细.txt"),"session",randomUUID());
  writeChat(
    /** 将样本文件作为本轮输入，沿用真实受理的版本归属校验。 */
    (db: DatabaseSync): void => bindRunFiles(db, owner,shop,thread.id,"turn1",[input.id]),
  );
  await captureWorkspaceTurn(owner,shop,thread.id,"turn1",[report,data],signal);
  const captured=workspaceTurn(owner,shop,thread.id,"turn1"),published=captured.items.find(item=>item.kind==="result")!;
  expect(captured.inputIds).toEqual([input.id]);expect(published.sourceIds).not.toContain(input.id);
  const meta=await (await reportRoute(req("/api/report?"+new URLSearchParams({sessionId:thread.id,turnId:"turn1"})),context())).json();
  expect(meta.report).toMatchObject({fileName:"report.html",paths:[report],html:true,excel:true});
  const source=published.sourceIds[0];expect(getWorkspaceItem(owner,shop,{sessionId:thread.id},source).sourcePath).toBe(data);
  net.mockImplementation(async()=>new Response("覆写后的内容"));net.mockClear();
  const reportUrl="/api/report?"+new URLSearchParams({sessionId:thread.id,turnId:"turn1",format:"html"});
  expect(await(await reportRoute(req(reportUrl),context())).text()).toContain("首次报告");expect(net).not.toHaveBeenCalled();
  shareWorkspaceItem(owner,shop,{sessionId:thread.id},published.id);
  withShopDb(db=>transaction(db,()=>{purgeWorkspaceSession(db,owner,shop,thread.id);db.prepare("DELETE FROM b1_history_meta WHERE session=?").run(thread.id);
    db.prepare("DELETE FROM b1_host_sessions WHERE id=?").run(thread.id);}));
  expect(listWorkspace(owner,shop,{},"shop").map(x=>x.id)).toEqual([published.id]);
  expect(()=>getWorkspaceItem(owner,shop,{},source)).toThrow();
  expect(getWorkspaceItem(owner,shop,{via:published.id},source).sourcePath).toBe(data);
  expect(()=>getWorkspaceItem(owner,shop,{sessionId:thread.id},input.id)).toThrow();
  expect(await(await reportRoute(req(reportUrl),context())).text()).toContain("首次报告");
});
it("归档按文件固定可用 Markdown 成果；重试时补入临时不可读的依据",async()=>{
  const t=makeSession(),signal=new AbortController().signal;
  const doc="outputs/门店数据来源.md",source="data/processed/范围.csv",refs=[doc,source];
  const manifest=refs.map((path,i)=>({id:"native-"+i,path,chat_id:"turn-doc"}));
  let failed=true;
  vi.stubGlobal("fetch",vi.fn(async(raw:string)=>{
    const url=new URL(raw);
    if(url.pathname.endsWith("artifacts")) return Response.json({artifacts:manifest});
    if(url.searchParams.get("path")===source && failed)return new Response(null,{status:503});
    return new Response(url.searchParams.get("path")===doc?"# 数据来源说明":"来源,覆盖\n预约表,11月");
  }));
  expect(await captureWorkspaceTurn(owner,shop,t.id,"turn-doc",refs,signal)).toEqual({archivedCount:1,missingCount:1});
  const partial=workspaceTurn(owner,shop,t.id,"turn-doc");
  expect(partial.items.map(item=>item.title)).toEqual(["门店数据来源.md"]);expect(partial.notice).toContain(source);
  failed=false;
  await captureWorkspaceTurn(owner,shop,t.id,"turn-doc",refs,signal);
  await captureWorkspaceTurn(owner,shop,t.id,"turn-doc",refs,signal);
  const items=workspaceTurn(owner,shop,t.id,"turn-doc").items;
  expect(items).toHaveLength(2);const result=items.find(row=>row.kind==="result")!;
  expect(result.title).toBe("门店数据来源.md");expect(result.sourceIds).toEqual([items.find(row=>row.kind==="process")!.id]);
  expect((await(await GET(req(result.url),context())).text())).toBe("# 数据来源说明");
});
it("同一会话同源路径的版本递增；工具实际打开的门店文件在报告引用后可回到原件",async()=>{
  const t=makeSession(),signal=new AbortController().signal;
  const original=await saveWorkspaceUpload(owner,shop,{},new File(["预约\n10"],"跨会话预约.csv"),"shop",randomUUID());
  const access=JSON.parse(openMapAccess(t,false,"查之前那张预约表")["X-QwenPaw-Data-Mcp-Headers"]).b1_maps["X-B1-Map-Access"];
  const report="reports/预约.html";let native="turn-A",body="第一版";
  withShopDb(db=>db.prepare("INSERT INTO b1_history_turns(session,lease,native,visible) VALUES(?,?,?,?)").run(t.id,t.lease,native,'{}'));
  vi.stubGlobal("fetch",vi.fn(async(raw:string,init?:RequestInit)=>{
    const url=new URL(raw);
    if(url.pathname.endsWith("/files/upload"))return Response.json({path:"uploads/"+((init?.body as FormData).get("file") as File).name});
    if(url.pathname.endsWith("/artifacts"))return Response.json({artifacts:[{path:report,chat_id:native,id:native}]});
    return new Response(body);
  }));
  const opened=await openNativeWorkspaceFile(access,original.id,signal);
  await captureWorkspaceTurn(owner,shop,t.id,native,[report,opened.path],signal);
  const first=workspaceTurn(owner,shop,t.id,native);
  expect(first).toMatchObject({openedIds:[original.id],inputIds:[],sourceIds:[original.id]});
  expect(first.items[0]).toMatchObject({version:1,sourceIds:[original.id]});
  native="turn-B";body="第二版";
  await captureWorkspaceTurn(owner,shop,t.id,native,[report],signal);
  expect(workspaceTurn(owner,shop,t.id,native).items[0].version).toBe(2);
  expect(getWorkspaceAttachments(owner,shop,{sessionId:t.id},[first.items[0].id])[0].bytes.toString()).toBe("第一版");
  const fileUrl=(turnId:string,path:string)=>"/api/artifact?"+new URLSearchParams({sessionId:t.id,turnId,path});
  expect(await(await artifactRoute(req(fileUrl("turn-A",report)),context())).text()).toBe("第一版");
  expect(await(await artifactRoute(req(fileUrl("turn-B",report)),context())).text()).toBe("第二版");
  expect(await(await artifactRoute(req(fileUrl("turn-A",opened.path)),context())).text()).toBe("预约\n10");
  expect((await artifactRoute(req(fileUrl("turn-B",opened.path)),context())).status).toBe(404);
  const other=makeSession();
  await captureWorkspaceTurn(owner,shop,other.id,native,[report],signal);
  expect(workspaceTurn(owner,shop,other.id,native).items[0].version).toBe(1);
});

it("原生 MCP 在现有调查服务发现并调用工具；模型不能传门店或他人草稿",async()=>{
  const current=makeSession(),another=makeSession();
  const local=await saveWorkspaceUpload(owner,shop,{sessionId:current.id},new File(["本店"],"订单汇总.txt"),"session",randomUUID());
  await saveWorkspaceUpload(owner,shop,{sessionId:another.id},new File(["另一场"],"订单私有.txt"),"session",randomUUID());
  const token=JSON.parse(openMapAccess(current,false,"查订单")["X-QwenPaw-Data-Mcp-Headers"]).b1_maps["X-B1-Map-Access"] as string;
  async function call(method:string,params:Record<string,unknown>,access=token){
    const res=await mcpPost(new Request("http://localhost/api/b1/map-tools",{method:"POST",headers:{
      "Content-Type":"application/json",Accept:"application/json, text/event-stream","X-B1-Map-Access":access
    },body:JSON.stringify({jsonrpc:"2.0",id:888,method,params})}));
    const json=await res.json();return json.result;
  }
  const listing=await call("tools/list",{});
  expect(listing.tools.map((i:{name:string})=>i.name)).toContain("open_workspace_file");
  const list=await call("tools/call",{name:"search_workspace",arguments:{query:"订单"}});
  expect(JSON.parse(list.content[0].text).items.map((i:{id:string})=>i.id)).toEqual([local.id]);
  const forbidden=await call("tools/call",{name:"search_workspace",arguments:{query:"订单"}},"");
  expect(forbidden.isError).toBe(true);
});
it("Host 登记但已清理的可选 raw 文件不会阻断 HTML/Excel 交付和已引用的数据",async()=>{
  const t=makeSession(),signal=new AbortController().signal;
  const docs=["报表.html","核对表.xlsx","data/processed/核对.csv"],missing="data/raw/临时.csv",privateInput="uploads/提交的口述.md";
  const files=[...docs,missing,privateInput].map(path=>({path,chat_id:"delivered",id:path}));
  vi.stubGlobal("fetch",vi.fn(async(raw:string)=>{
    const url=new URL(raw);
    if(url.pathname.endsWith("artifacts"))return Response.json({artifacts:files});
    if(url.searchParams.get("path")===missing)return new Response(null,{status:404});
    return new Response("可复核的数据");
  }));
  await captureWorkspaceTurn(owner,shop,t.id,"delivered",[...docs,privateInput],signal);
  const stored=workspaceTurn(owner,shop,t.id,"delivered");
  expect(stored.items.filter(i=>i.kind==="result").map(i=>i.title).sort()).toEqual(docs.slice(0,2).sort());
  expect(stored.unavailable).toEqual([{path:missing,reason:"原生会话已无此文件"}]);
  expect(stored.notice).toContain(missing);
});

it("口述笔记召回固定版本，只有明确引用才成为报告依据",async()=>{
  const t=makeSession(),signal=new AbortController().signal;
  const fields={noteId:"parking",title:"停车条件"};
  const old=saveWorkspaceNote(owner,shop,{...fields,revision:1,markdown:"东侧入口开放"});
  linkWorkspaceRecall(owner,shop,t.id,"turn-note",[old.id]);
  saveWorkspaceNote(owner,shop,{...fields,revision:2,markdown:"东侧入口暂时封闭"});
  const report="reports/停车复盘.html",ref="uploads/"+old.id+".md";
  vi.stubGlobal("fetch",vi.fn(async(url:string)=>url.endsWith("artifacts")?
    Response.json({artifacts:[{path:report,chat_id:"turn-note",id:"r"}]}):new Response("商家修订前的记录")));
  await captureWorkspaceTurn(owner,shop,t.id,"turn-note",[report,ref],signal);
  const saved=workspaceTurn(owner,shop,t.id,"turn-note");
  expect(saved.recalledIds).toEqual([old.id]);expect(saved.openedIds).toEqual([]);
  expect(saved.items[0].sourceIds).toEqual([old.id]);
  const url="/api/artifact?"+new URLSearchParams({sessionId:t.id,turnId:"turn-note",path:ref});
  expect(await(await artifactRoute(req(url),context())).text()).toBe("东侧入口开放");
  linkWorkspaceRecall(owner,shop,t.id,"other-turn",[old.id]);
  expect(workspaceTurn(owner,shop,t.id,"other-turn").sourceIds).toEqual([]);
});

it("纯本地笔记轮只读取经营库且不向 Host 拉取资料",async()=>{
  const t=makeSession(),turnId="note-"+randomUUID();
  withShopDb(db=>db.prepare("INSERT INTO b1_history_turns(session,lease,native,visible) VALUES(?,?,?,?)").run(t.id,t.lease,turnId,'{}'));
  releaseThread(t);
  const note=saveWorkspaceNote(owner,shop,{noteId:randomUUID(),revision:1,title:"临时调整",markdown:"周五延后开店",sessionId:t.id,turnId,scope:"session"});
  const net=vi.fn();vi.stubGlobal("fetch",net);
  const out=await GET(req("/workspace?"+new URLSearchParams({sessionId:t.id,turnId})),context());
  const value=await out.json();expect(value.items[0].id).toBe(note.id);expect(net).not.toHaveBeenCalled();
});

it("限定附件时只列选中的固定版本、限制打开及地图调用；续答沿用，下一轮可按需查本店",async()=>{
  const session=makeSession(),scope={owner,shop,datasource:"workspace-ds",period:"week" as const};
  const old=saveWorkspaceNote(owner,shop,{noteId:"规则",revision:1,title:"规则 V1.0",markdown:"九点开门"});
  const latest=saveWorkspaceNote(owner,shop,{noteId:"规则",revision:2,title:"规则 V1.1",markdown:"十点开门"});
  const file=await saveWorkspaceUpload(owner,shop,{sessionId:session.id},new File(["订单"],"本轮.csv"),"session",randomUUID());
  const headers=openMapAccess(session,false,"只看这份记录",undefined,[old.id,file.id]);
  const token=JSON.parse(headers["X-QwenPaw-Data-Mcp-Headers"]).b1_maps["X-B1-Map-Access"] as string;
  const signal=new AbortController().signal;
  const fetcher=vi.fn(async(_url:string,init?:RequestInit)=>Response.json({path:"uploads/"+((init?.body as FormData).get("file") as File).name}));
  vi.stubGlobal("fetch",fetcher);
  expect(searchNativeWorkspace(token,"").items.map(row=>row.id).sort()).toEqual([old.id,file.id].sort());
  expect(searchNativeWorkspace(token,"十点").items).toHaveLength(0);
  await expect(openNativeWorkspaceFile(token,latest.id,signal)).rejects.toMatchObject({status:404});
  await expect(mapFromNative(token,{keyword:"交通"},signal)).rejects.toMatchObject({status:403});
  expect(fetcher).not.toHaveBeenCalled();
  expect((await openNativeWorkspaceFile(token,old.id,signal)).path).toBe("uploads/"+old.id+".md");
  releaseThread(session);
  const resumed=claimThread(scope,session.id);
  expect(resumedWorkspaceRestriction(resumed,owner,shop)).toEqual([old.id,file.id]);
  expect(resumedWorkspaceRestriction(resumed,"other",shop)).toBeUndefined();
  openMapAccess(resumed,true,"继续");
  expect(searchNativeWorkspace(token,"十点").items).toHaveLength(0);
  openMapAccess(resumed,true,"这次不使用任何资料",undefined,[]);
  expect(searchNativeWorkspace(token,"").items).toEqual([]);
  await expect(openNativeWorkspaceFile(token,file.id,signal)).rejects.toMatchObject({status:404});
  releaseThread(resumed);
  const next=claimThread(scope,session.id);
  const newHeaders=openMapAccess(next,false,"查询门店数据");
  const newToken=JSON.parse(newHeaders["X-QwenPaw-Data-Mcp-Headers"]).b1_maps["X-B1-Map-Access"] as string;
  expect(()=>searchNativeWorkspace(token,"")).toThrow();
  expect(searchNativeWorkspace(newToken,"十点").items.map(row=>row.id)).toEqual([latest.id]);
  expect(resumedWorkspaceRestriction(next,owner,shop)).toBeUndefined();
});

it("正文引用缺失派生副本仍可交付其余文件；原始附件单列，仅重试缺项，恢复后补齐引用",
/** 旧文件目录可补齐缺失依赖，但原生会话不会因此重新出现在业务历史中。 */
async (): Promise<void> => {
  const t=makeSession(),signal=new AbortController().signal,turn="strict-case";
  const raw="data/raw/预约记录.csv",detail="data/processed/预约汇总.csv",report="预约报告.html",refs=[report,detail,raw];
  const original=await saveWorkspaceUpload(owner,shop,{sessionId:t.id},new File(["实际上传的字节"],"预约记录.csv"),"session",randomUUID());
  writeChat(
    /** 将样本文件作为本轮输入，沿用真实受理的版本归属校验。 */
    (db: DatabaseSync): void => bindRunFiles(db, owner,shop,t.id,turn,[original.id]),
  );
  const body=refs.map(path=>"["+path+"](#artifact:"+path+")").join("\n");
  const answer=body+"\n\n本轮资料尚未归档。可在「查看依据」重试。";
  withShopDb(db=>db.prepare("INSERT INTO b1_history_turns(session,lease,native,visible) VALUES(?,?,?,?)").run(t.id,t.lease,turn,JSON.stringify({answer})));
  releaseThread(t);
  withShopDb(db=>db.prepare("UPDATE b1_history_meta SET status='done' WHERE session=?").run(t.id));
  /** 尝试从业务历史访问旧会话，资料补齐前后都应拒绝。 */
  const readOldSession = (): void => { historyDetail(owner, shop, t.id); };
  expect(readOldSession).toThrow(expect.objectContaining({ status: 404 }));
  let missing=true,reportBody="正式版";
  const requests:string[]=[];
  const manifest=refs.map(path=>({path,chat_id:turn,id:path}));
  vi.stubGlobal("fetch",vi.fn(async(rawUrl:string)=>{
    const url=new URL(rawUrl);
    if(url.pathname.endsWith("artifacts"))return Response.json({artifacts:manifest});
    const path=url.searchParams.get("path")!;
    requests.push(path);
    if(path===raw && missing)return new Response(null,{status:404});
    return new Response(path===report?reportBody:path===detail?"核对明细":"恢复的派生副本字节");
  }));
  expect(await captureWorkspaceTurn(owner,shop,t.id,turn,refs,signal)).toEqual({archivedCount:2,missingCount:1});
  const first=workspaceTurn(owner,shop,t.id,turn);
  const finalized=first.items.find(item=>item.kind==="result")!;
  expect(first.inputIds).toEqual([original.id]);
  expect(first.sourceIds).not.toContain(original.id);expect(first.unavailable).toEqual([{path:raw,reason:"原生会话已无此文件"}]);
  expect(finalized.sourceIds).toEqual([first.items.find(item=>item.kind==="process")!.id]);
  const ev="/workspace?"+new URLSearchParams({sessionId:t.id,turnId:turn});
  const reportUrl="/api/report?"+new URLSearchParams({sessionId:t.id,turnId:turn,format:"html"});
  expect(await(await reportRoute(req(reportUrl),context())).text()).toContain("正式版");
  requests.length=0;reportBody="已改变的原生路径";
  const retry=await(await GET(req(ev),context())).json();expect(retry.unavailable[0].path).toBe(raw);expect(requests).toEqual([raw]);
  missing=false;requests.length=0;
  const recovered=await(await GET(req(ev),context())).json();
  expect(requests).toEqual([raw]);expect(recovered.unavailable).toEqual([]);expect(recovered.items).toHaveLength(3);
  expect(readOldSession).toThrow(expect.objectContaining({ status: 404 }));
  const saved=workspaceTurn(owner,shop,t.id,turn),fixed=saved.items.find(item=>item.kind==="result")!;
  expect(fixed.id).toBe(finalized.id);expect(fixed.version).toBe(1);
  expect(Buffer.from(await(await GET(req(fixed.downloadUrl),context())).arrayBuffer())).toEqual(Buffer.from("正式版"));
  const restoredCopy=saved.items.find(item=>item.sourcePath===raw)!;
  expect(await(await GET(req(restoredCopy.downloadUrl),context())).text()).toBe("恢复的派生副本字节");
  expect(await(await GET(req(original.downloadUrl),context())).text()).toBe("实际上传的字节");
  expect(fixed.sourceIds).toHaveLength(2);expect(fixed.sourceIds).not.toContain(original.id);
  expect(await(await reportRoute(req(reportUrl),context())).text()).toContain("正式版");
  requests.length=0;await GET(req(ev),context());expect(requests).toEqual([]);
});

it("历史正文清单按店、会话与轮次读取，三张图与两个缺项分别记录和重查",async()=>{
  const t=makeSession(),turn="four-pictures",signal=new AbortController().signal;
  const paths=["a.png","b.png","c.png","d.png","issues.csv"].map(name=>"data/processed/"+name);
  const answer=paths.map((path,i)=>(i===0?"!":"")+"[图件](#artifact:"+path+")").join("\n");
  withShopDb(db=>db.prepare("INSERT INTO b1_history_turns(session,lease,native,visible) VALUES(?,?,?,?)").run(t.id,t.lease,turn,JSON.stringify({answer})));
  releaseThread(t);
  const png=Buffer.from("89504e470d0a1a0a","hex"),source=paths.map(path=>({id:path,chat_id:turn,path}));
  const requests:string[]=[];
  let ready=false;
  vi.stubGlobal("fetch",vi.fn(async(raw:string)=>{
    const url=new URL(raw);
    if(url.pathname.endsWith("/artifacts"))return Response.json({artifacts:source});
    const path=url.searchParams.get("path")!;requests.push(path);
    if(path===paths[3] || (!ready&&path===paths[4]))return new Response(null,{status:404});
    return new Response(path.endsWith(".png")?new Uint8Array(png):"现场项目,数量\n门头,1");
  }));
  await captureWorkspaceTurn(owner,shop,t.id,turn,paths,signal);
  const url="/workspace?"+new URLSearchParams({view:"turn-media",sessionId:t.id,turnId:turn});
  requests.length=0;
  const manifest=await(await GET(req(url),context())).json();
  expect(manifest.links.filter((v:{item:unknown})=>v.item)).toHaveLength(3);
  expect(manifest.gaps.map((v:{path:string})=>v.path)).toEqual(paths.slice(3));
  const picture=await GET(req(manifest.links[0].item.url),context());
  expect(picture.headers.get("Content-Type")).toBe("image/png");
  expect(picture.headers.get("X-Content-Type-Options")).toBe("nosniff");
  const other=makeSession();
  const otherUrl="/workspace?"+new URLSearchParams({view:"input-files",sessionId:other.id,ids:manifest.links[0].item.id});
  expect((await(await GET(req(otherUrl),context())).json()).items).toHaveLength(0);
  expect(requests).toEqual([]);
  ready=true;
  const retry=new Request("https://example.test/workspace",{method:"PATCH",headers:{Cookie:"shop_manager="+cookie,Origin:"https://example.test","Content-Type":"application/json"},
    body:JSON.stringify({action:"retry-file",sessionId:t.id,turnId:turn,path:paths[4]})});
  const outcome=await(await PATCH(retry,context())).json();
  expect(outcome.links[4].item.mime).toBe("text/csv");expect(outcome.gaps.map((v:{path:string})=>v.path)).toEqual([paths[3]]);
  expect(requests).toEqual([paths[4]]);
  expect(outcome.links[0].item.id).toBe(manifest.links[0].item.id);
});

it("正文中的原图副本按本轮输入与内容版本还原，内容改变或属于其他会话时保留归档版本",async()=>{
  const t=makeSession(),other=makeSession(),turn="source-identity",signal=new AbortController().signal;
  const bytes=new Uint8Array([137,80,78,71,13,10,26,10,1]);
  const input=await saveWorkspaceUpload(owner,shop,{sessionId:t.id},new File([bytes],"门头.png"),"session",randomUUID());
  const privateFile=await saveWorkspaceUpload(owner,shop,{sessionId:other.id},new File([bytes],"其他会话.png"),"session",randomUUID());
  writeChat(
    /** 将样本文件作为本轮输入，沿用真实受理的版本归属校验。 */
    (db: DatabaseSync): void => bindRunFiles(db, owner,shop,t.id,turn,[input.id]),
  );
  const paths=["uploads/"+input.id+".png","uploads/"+input.id+"-1.png","uploads/"+privateFile.id+".png"];
  const answer=paths.map(path=>"[查看原图](#artifact:"+path+")").join("、");
  withShopDb(db=>db.prepare("INSERT INTO b1_history_turns(session,lease,native,visible) VALUES(?,?,?,?)").run(t.id,t.lease,turn,JSON.stringify({answer})));
  releaseThread(t);
  vi.stubGlobal("fetch",vi.fn(async(raw:string)=>{
    const url=new URL(raw);
    if(url.pathname.endsWith("/artifacts"))return Response.json({artifacts:paths.map(path=>({path,id:path,chat_id:turn}))});
    return new Response(url.searchParams.get("path")===paths[1]?new Uint8Array([...bytes,2]):bytes);
  }));
  await captureWorkspaceTurn(owner,shop,t.id,turn,paths,signal);
  const manifest=await(await GET(req("/workspace?"+new URLSearchParams({view:"turn-media",sessionId:t.id,turnId:turn})),context())).json();
  expect(manifest.links[0].item).toMatchObject({id:input.id,kind:"upload",title:"门头.png"});
  expect(manifest.links[1].item).toMatchObject({kind:"process",sourcePath:paths[1]});
  expect(manifest.links[2].item).toMatchObject({kind:"process",sourcePath:paths[2]});
  expect(manifest.links[2].item.id).not.toBe(privateFile.id);
});
