// @vitest-environment node
/** 业务 MCP 工具只返回经营语言结果，并严格沿用会话授权范围。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { diagnosisWindows } from "@/domain/b1/evidence";
import { createShop, withShopDb } from "@/server/shops/store";
import { historySchema, reserveHostThread, type HostThread } from "./host-chat-store";
import { openMapAccess } from "./field-investigation";
import { tables } from "./host-snapshot";
import { groupScopeKey, ownerGroupKey } from "./group-snapshot";
import { businessRecords, compareTraffic, entranceFlow, storeOverview, trafficSummary } from "./store-tools";
import { POST as mcpPost } from "@/app/api/b1/store-tools/route";

const owner="store-tool-owner";
const asOf="2026-12-08T03:04:00.000Z";
let dir:string,shopId:string,file:string,thread:HostThread,token:string;

function tokenFrom(headers:Record<string,string>){
  return JSON.parse(headers["X-QwenPaw-Data-Mcp-Headers"]).b1_store["X-B1-Store-Access"] as string;
}

function createTables(db:DatabaseSync,group:boolean){
  for(const [table,fields] of Object.entries(tables)){
    if(!group){
      db.exec("CREATE TABLE "+table+" ("+fields+")");
      continue;
    }
    const prefix=table==="store_profile"?"scope_key TEXT NOT NULL, ":table==="metric_definitions"?"":"shop_id TEXT NOT NULL, ";
    db.exec("CREATE TABLE "+table+" ("+prefix+fields+")");
  }
}

function insertTraffic(db:DatabaseSync,shop:string|null,start:string,people:number,group:boolean){
  const columns=group?"shop_id,start_utc,local_date,local_hour,camera_id,revision,quality,valid_seconds,zone_id,zone_label,person_seconds,occupied_seconds,empty_seconds,unknown_seconds,camera_name"
    :"start_utc,local_date,local_hour,camera_id,revision,quality,valid_seconds,zone_id,zone_label,person_seconds,occupied_seconds,empty_seconds,unknown_seconds,camera_name";
  const values=[...group&&shop?[shop]:[],start,start.slice(0,10),11,"camera-1",7,"main",300,"zone-1","内区左",people*300,300,0,0,"入口机位"];
  db.prepare("INSERT INTO zone_occupancy_5m ("+columns+") VALUES ("+values.map(()=>"?").join(",")+")").run(...values);
}

function insertEntrance(db:DatabaseSync,shop:string|null,start:string,group:boolean){
  const columns=group?"shop_id,start_utc,local_date,local_hour,camera_id,revision,quality,valid_seconds,entries,exits,uncertain,camera_name"
    :"start_utc,local_date,local_hour,camera_id,revision,quality,valid_seconds,entries,exits,uncertain,camera_name";
  const values=[...group&&shop?[shop]:[],start,start.slice(0,10),11,"door",7,"main",300,5,4,0,"门口机位"];
  db.prepare("INSERT INTO entrance_flow_5m ("+columns+") VALUES ("+values.map(()=>"?").join(",")+")").run(...values);
}

function populateSingle(path:string,id:string){
  const db=new DatabaseSync(path);createTables(db,false);
  const windows=diagnosisWindows("week",new Date(asOf));
  db.prepare("INSERT INTO store_profile VALUES (?,?,?,?,?,?,?,?,?)").run(id,"门诊店","餐饮","测试路 1 号",null,null,null,"08:00-22:00",asOf);
  for(const [name,count] of [["zone_occupancy_5m",2],["entrance_flow_5m",1],["entry_activity",1],["feedback_activity",1],
    ["member_activity",1],["task_activity",1],["merchant_measures",1]])
    db.prepare("INSERT INTO coverage VALUES (?,?,?,?)").run(name,1,count,"测试记录");
  insertTraffic(db,null,windows.current.start,2,false);insertTraffic(db,null,windows.previous.start,1,false);
  insertEntrance(db,null,windows.current.start,false);
  const key=[windows.previous.start,windows.previous.end,windows.current.start,windows.current.end].join("/");
  db.prepare("INSERT INTO merchant_measures VALUES (?,?,?,?,?,?,?,?,?)")
    .run(key,"current",windows.current.start,windows.current.end,"全店","营业额",1000,"元","按记录填报");
  const date=windows.current.start.slice(0,10);
  db.prepare("INSERT INTO entry_activity VALUES (?,?,?,?)").run(date,11,"门口","2");
  db.prepare("INSERT INTO feedback_activity VALUES (?,?,?,?,?)").run(date,"门口",2,"低分内部反馈",1);
  db.prepare("INSERT INTO member_activity VALUES (?,?,?,?)").run(date,"门口",3,1);
  db.prepare("INSERT INTO task_activity VALUES (?,?,?,?,?)").run(date,"门口","二维码",2,1);
  db.close();
}

beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),"store-tools-"));
  vi.stubEnv("SHOP_DATA_DIR",dir);
  vi.stubEnv("DEMO_MERCHANT_OWNER",owner);
  shopId=createShop(owner,{name:"测试门店",category:"restaurant"}).merchant.id;
  file=join(dir,"snapshot.sqlite");populateSingle(file,shopId);
  vi.stubEnv("B1_HOST_BINDINGS",JSON.stringify({shops:{[shopId]:{datasourceId:"store-ds",dataFile:file}}}));
  thread=withShopDb(db=>{historySchema(db);return reserveHostThread(db,{owner,shop:shopId,datasource:"store-ds",period:"week",asOf});});
  token=tokenFrom(openMapAccess(thread,false,"看看经营情况"));
});
afterEach(()=>{
  vi.unstubAllEnvs();
  rmSync(dir,{recursive:true,force:true});
});

it("单店工具返回经营语言结果，比较只使用两期同时段完整记录",()=>{
  const overview=JSON.parse(storeOverview(token));
  expect(overview).toMatchObject({status:"ready"});
  expect(overview.summary).toContain("门诊店");
  expect(JSON.stringify(overview)).not.toMatch(/zone_occupancy_5m|entrance_flow_5m|merchant_measures/);
  const traffic=JSON.parse(trafficSummary(token,{includeHourly:false}));
  expect(traffic).toMatchObject({status:"ready"});
  expect(traffic.data[0]).toMatchObject({"平均在场人数":2,"有人时段占比":100,"观测分钟":5});
  const compared=JSON.parse(compareTraffic(token,{}));
  expect(compared.data[0]).toMatchObject({"可比较":true,"本期平均在场人数":2,"对比期平均在场人数":1,"变化人数":1});
  const flow=JSON.parse(entranceFlow(token,{}));
  expect(flow.data[0]).toMatchObject({"可靠":true,"进入人次":5,"离开人次":4});
  const records=JSON.parse(businessRecords(token,{}));
  expect(records.data.经营者填报[0]).toMatchObject({指标:"营业额",数值:1000,单位:"元"});
  expect(JSON.stringify(records)).not.toMatch(/zone_occupancy_5m|merchant_measures/);
});

it("MCP 路由暴露业务工具；无令牌和限定仅用附件时拒绝访问",async()=>{
  async function call(method:string,params:Record<string,unknown>,access=token){
    const response=await mcpPost(new Request("http://localhost/api/b1/store-tools",{method:"POST",headers:{
      "Content-Type":"application/json",Accept:"application/json, text/event-stream","X-B1-Store-Access":access,
    },body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})}));
    return (await response.json()).result;
  }
  const listing=await call("tools/list",{});
  expect(listing.tools.map((tool:{name:string})=>tool.name)).toEqual(expect.arrayContaining(
    ["get_store_overview","get_traffic_summary","compare_traffic_periods","get_entrance_flow","get_business_records"]));
  const overview=await call("tools/call",{name:"get_store_overview",arguments:{}});
  expect(JSON.parse(overview.content[0].text)).toMatchObject({status:"ready"});
  const denied=await call("tools/call",{name:"get_store_overview",arguments:{}},"");
  expect(denied.isError).toBe(true);
  const restricted=tokenFrom(openMapAccess(thread,false,"只看附件",undefined,["attachment-id"]));
  const blocked=await call("tools/call",{name:"get_store_overview",arguments:{}},restricted);
  expect(blocked.isError).toBe(true);
  expect(blocked.content[0].text).toContain("限定本轮只使用所选资料");
});

it("跨店工具按门店分别返回，不合并同名区域",()=>{
  const owner2="store-tool-owner-group";
  vi.stubEnv("DEMO_MERCHANT_OWNER",owner2);
  const first=createShop(owner2,{name:"一号店",category:"restaurant"}).merchant.id;
  const second=createShop(owner2,{name:"二号店",category:"restaurant"}).merchant.id;
  const scopeKey=groupScopeKey(owner2,[first,second]),bindingKey=ownerGroupKey(owner2);
  const groupFile=join(dir,"group.sqlite"),db=new DatabaseSync(groupFile);createTables(db,true);
  const windows=diagnosisWindows("week",new Date(asOf));
  for(const [id,name,people] of [[first,"一号店",2],[second,"二号店",4]] as const){
    db.prepare("INSERT INTO store_profile VALUES (?,?,?,?,?,?,?,?,?,?)").run(bindingKey,id,name,"餐饮","测试路",null,null,null,"08:00-22:00",asOf);
    db.prepare("INSERT INTO coverage VALUES (?,?,?,?,?)").run(id,"zone_occupancy_5m",1,1,"测试");
    insertTraffic(db,id,windows.current.start,people,true);
  }
  db.close();
  vi.stubEnv("B1_HOST_BINDINGS",JSON.stringify({groups:{[bindingKey]:{datasourceId:"group-ds",dataFile:groupFile}}}));
  const groupOwner="b1:all:"+scopeKey+":"+Buffer.from(owner2).toString("base64url");
  const groupShop=[first,second].sort()[0];
  const groupThread=withShopDb(store=>{historySchema(store);return reserveHostThread(store,{owner:groupOwner,shop:groupShop,datasource:"group-ds",period:"week",asOf});});
  const groupToken=tokenFrom(openMapAccess(groupThread,false,"比较各店"));
  const summary=JSON.parse(trafficSummary(groupToken,{includeHourly:false}));
  expect(summary.data).toHaveLength(2);
  expect(summary.data).toEqual(expect.arrayContaining([
    expect.objectContaining({门店:"一号店",区域:"一号店 · 入口机位 · 内区左",平均在场人数:2}),
    expect.objectContaining({门店:"二号店",区域:"二号店 · 入口机位 · 内区左",平均在场人数:4}),
  ]));
});
