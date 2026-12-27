// @vitest-environment node
/** 真实 SQLite 和 HTTP 入口校验历史管理、命名竞争、旧会话与删除后的访问。 */
import { createHash,randomUUID } from "node:crypto";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,beforeEach,expect,it,vi } from "vitest";
import { DELETE,GET,PATCH } from "@/app/api/merchant/shops/[id]/diagnosis/chat/history/route";
import { createShop,withShopDb } from "@/server/shops/store";
import { lookupWorkbookSubmission,saveWorkbookHistory } from "./history";
import { claimThread,createThread,historySchema,markActive,releaseThread } from "./host-chat-store";
import { ownedArtifactPrefix } from "./report-files";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

const {generate}=vi.hoisted(()=>({generate:vi.fn()}));
vi.mock("ai",async orig=>({...await orig<typeof import("ai")>(),generateText:generate}));
const cookie="a".repeat(64),owner=createHash("sha256").update(cookie).digest("hex");
const asOf="2026-11-01T04:00:00.000Z";
let directory:string,shop:string,finish:(value:{text:string})=>void;
beforeEach(()=>{
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  directory=mkdtempSync(join(tmpdir(),"b1-session-management-"));
  vi.stubEnv("SHOP_DATA_DIR",directory);
  shop=createShop(owner,{name:"历史管理测试",category:"restaurant"}).merchant.id;
  vi.stubEnv("B1_HOST_SHOP_ID",shop);vi.stubEnv("B1_HOST_DATASOURCE_ID","private-ds");
  vi.stubEnv("ALIBABA_API_KEY","test");vi.stubEnv("QWENPAW_DATA_API_TOKEN","test");
  generate.mockReset().mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();rmSync(directory,{recursive:true,force:true});});
function scope(){return {owner,shop,datasource:"private-ds",period:"week" as const,asOf};}
function request(method:"GET"|"PATCH"|"DELETE",query="",body?:unknown,target=shop){
  const url="https://example.test/api/merchant/shops/"+target+"/diagnosis/chat/history"+query;
  const req=new Request(url,{method,headers:{Cookie:"shop_manager="+cookie,Origin:"https://example.test"},
    body:body===undefined ? undefined : JSON.stringify(body)});
  return ({GET,PATCH,DELETE})[method](req,{params:Promise.resolve({id:target})});
}
function change(id:string,action:string,title?:string) {return request("PATCH","",{sessionId:id,action,title});}
const turn={question:"这两周午市每单消费变了吗？",answer:"",progress:[]};
const report={summary:null,columns:["金额"],rows:[[5]],inputRows:1,query:"select 5",partial:false};
it("首个已接受的问题发起一次取名；人工改名、置顶、归档恢复均不改变对话时间",async()=>{
  const t=createThread(scope(),"ses_test");
  markActive(t,"chat_test",turn);
  releaseThread(t,null,turn,"done");
  const first=(await(await request("GET")).json()).sessions[0];
  expect(first).toMatchObject({id:t.id,titlePending:true,title:turn.question});
  expect(JSON.parse(generate.mock.calls[0][0].prompt)).toEqual({任务:"门店经营诊断",首问:turn.question});
  const t2=claimThread(scope(),t.id);markActive(t2,"chat_next",{...turn,question:"进一步分析"});releaseThread(t2,null,turn,"done");
  expect(generate).toHaveBeenCalledTimes(1);
  const before=(await(await request("GET")).json()).sessions[0].updatedAt;
  expect((await change(t.id,"rename","   ")).status).toBe(422);
  expect((await change(t.id,"rename","午市经营复核")).status).toBe(200);
  finish({text:"模型迟到的标题"});await new Promise(resolve=>setTimeout(resolve,0));
  expect(await(await change(t.id,"pin")).json()).toMatchObject({session:{title:"午市经营复核",pinnedAt:expect.any(String),updatedAt:before}});
  await change(t.id,"archive");
  expect((await(await request("GET")).json()).sessions).toHaveLength(0);
  expect((await(await request("GET","?archived=true")).json()).sessions[0]).toMatchObject({archivedAt:expect.any(String),title:"午市经营复核"});
  expect((await change(t.id,"pin")).status).toBe(409);
  await change(t.id,"restore");
  const restored=(await(await request("GET","?sessionId="+t.id)).json()).session;
  expect(restored.title).toBe("午市经营复核");expect(restored.archivedAt).toBeUndefined();expect(restored.pinnedAt).toBeUndefined();
});
it("单表可自动命名；删除清除结果、阻止重复提交恢复及跨店管理",async()=>{
  const input={...scope(),requestId:randomUUID(),question:"渠道实收合计？",fileName:"私有文件.csv",report};
  const s=saveWorkbookHistory(input);
  expect(s.titlePending).toBe(true);
  expect((await(await request("GET")).json()).sessions[0].fileName).toBe("私有文件.csv");
  expect(generate.mock.calls[0][0].prompt).not.toContain("私有文件");
  finish({text:"渠道实收汇总"});
  await vi.waitFor(()=>expect(lookupWorkbookSubmission(owner,shop,input.requestId)?.title).toBe("渠道实收汇总"));
  expect(saveWorkbookHistory(input).id).toBe(s.id);expect(generate).toHaveBeenCalledTimes(1);
  const other=createShop(owner,{name:"另一门店",category:"restaurant"}).merchant.id;
  expect((await request("DELETE","?sessionId="+s.id,undefined,other)).status).toBe(404);
  expect((await request("DELETE","?sessionId="+s.id)).status).toBe(200);
  expect((await request("GET","?sessionId="+s.id)).status).toBe(404);
  expect(()=>saveWorkbookHistory(input)).toThrow("已被删除");
  expect(()=>lookupWorkbookSubmission(owner,shop,input.requestId)).toThrow("已被删除");
  expect(withShopDb(db=>db.prepare("SELECT payload FROM b1_workbook_history WHERE id=?").get(s.id)?.payload)).toBe("");
});
it("正在运行的原生会话停止并删除后，续聊、报告、原始文件和迟到回写均失去映射",async()=>{
  const t=createThread(scope(),"ses_private"); markActive(t,"chat_run",turn);
  const network=vi.fn(async()=>new Response(null,{status:200}));vi.stubGlobal("fetch",network);
  expect(ownedArtifactPrefix(owner,shop,t.id)).toBe("/sessions/ses_private");
  expect((await request("DELETE","?sessionId="+t.id)).status).toBe(200);
  const calls=network.mock.calls as unknown as [string,RequestInit][];
  expect(calls[0][0]).toContain("chat/stop?");expect(calls[1][1].method).toBe("DELETE");
  finish({text:"不可复活"});await new Promise(resolve=>setTimeout(resolve,0));
  releaseThread(t,null,turn,"done");
  expect((await request("GET","?sessionId="+t.id)).status).toBe(404);
  expect(()=>claimThread(scope(),t.id)).toThrow("找不到");
  expect(()=>ownedArtifactPrefix(owner,shop,t.id)).toThrow("找不到");
  expect((await(await request("GET")).json()).sessions).toEqual([]);
});
it("旧会话回读资料时优先返回人工标题，原生不可访问时仍可归档",async()=>{
  const id=randomUUID();withShopDb(db=>{historySchema(db);
    db.prepare("INSERT INTO b1_host_sessions(id,owner,shop,datasource,period,as_of,upstream) VALUES(?,?,?,?,?,?,?)")
      .run(id,owner,shop,"private-ds","week",asOf,"ses_old");
  });
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({error:"offline"},{status:503})));
  expect((await change(id,"rename","人工命名")).status).toBe(200);
  expect(await(await request("GET","?sessionId="+id)).json()).toMatchObject({session:{title:"人工命名"}});
  expect((await change(id,"archive")).status).toBe(200);
  expect((await request("DELETE","?sessionId="+id)).status).toBe(502);
  expect(await(await request("GET","?archived=true")).json()).toMatchObject({sessions:[{id,title:"人工命名"}]});
});
