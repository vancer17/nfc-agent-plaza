// @vitest-environment node
/** 真实 SQLite 双库，使用当前周开始的前后两周，始终不依赖现场数据或模型。 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { diagnosisWindows } from "@/domain/b1/evidence";
import { createShop,withShopDb } from "@/server/shops/store";
import { GET } from "@/app/api/merchant/shops/[id]/diagnosis/route";
import type { B1View } from "@/domain/b1/diagnosis";
import { collectB1Claims } from "./claims";
import { refreshShopSnapshot } from "./host-snapshot";
import { groupScopeKey, refreshGroupSnapshot } from "./group-snapshot";
import { readB1Evidence } from "./evidence";
import { compareTraffic, entranceFlow, trafficSummary } from "./store-traffic";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

const now = new Date("2026-12-08T03:04:00Z");
const current = Date.parse(diagnosisWindows("week",now).current.start)/1000;
const prior = current-604800;
const zone = {key:"z",label:"试衣区",polygon:[[0,0],[1,0],[0,1]]};
const camera = {cameraId:"lobby",sourceId:"private_source",revision:7,enabled:true,quality:"main",fps:5,zones:[zone],
  door:{line:[[.5,.1],[.5,.9]],inside:[[.6,0],[1,0],[1,1]],outside:[[.4,0],[0,0],[0,1]]}};
const owner="b1-owner";
let dir: string, db: DatabaseSync, id: string, shop: ReturnType<typeof createShop>;

beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),"b1-traffic-"));
  vi.stubEnv("SHOP_DATA_DIR",dir);
  vi.stubEnv("DEMO_MERCHANT_OWNER",owner);
  vi.useFakeTimers({toFake:["Date"]}).setSystemTime(now);
  shop=createShop(owner,{name:"当期门店",category:"restaurant"});
  id=shop.merchant.id;
  withShopDb(store=>{
    store.exec("CREATE TABLE monitor_analytics(shop TEXT,owner TEXT,payload TEXT,bindings TEXT)");
    store.prepare("INSERT INTO monitor_analytics VALUES(?,?,?,?)").run(id,owner,JSON.stringify({version:7,cameras:[camera]}),"private_binding");
  });
  mkdirSync(join(dir,"monitor"));
  db=new DatabaseSync(join(dir,"monitor","traffic.sqlite"));
  const keys="shop TEXT,camera TEXT,source TEXT,revision INTEGER,quality TEXT,start INTEGER";
  db.exec(`CREATE TABLE zone_occupancy_5m (${keys},area TEXT,person_seconds REAL,occupied_seconds REAL,empty_seconds REAL,
    valid_seconds REAL,unknown_seconds REAL,count_histogram TEXT);
    CREATE TABLE entrance_flow_5m (${keys},entries INTEGER,exits INTEGER,uncertain INTEGER,valid_seconds REAL);`);
});

afterEach(()=>{
  db.close();vi.useRealTimers();vi.unstubAllEnvs();
  rmSync(dir,{recursive:true,force:true});
});

function insert(start:number,n:number,seconds=300,unknown=0) {
  db.prepare("INSERT INTO zone_occupancy_5m VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(id,"lobby","private_source",7,"main",start,"z",n*seconds,n?seconds:0,n?0:seconds,seconds,unknown,JSON.stringify({[n]:seconds}));
}

function flow(start:number,entries:number) {
  db.prepare("INSERT INTO entrance_flow_5m VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(id,"lobby","private_source",7,"main",start,entries,1,2,300);
}

async function read() {
  const req=new Request(`http://localhost/api/merchant/shops/${id}/diagnosis?period=week`);
  const res=await GET(req,{params:Promise.resolve({id})});
  expect(res.status).toBe(200);
  return await res.json() as B1View;
}

it("本店按有效时长加权，完整同期只比共同时间。未结束的本期桶和对照期对应桶都排除",async()=>{
  insert(prior,1);insert(current,2);
  insert(prior+300,5);insert(current+300,0,120,90);
  insert(current+3600,0);
  const partial = current+35*3600;
  insert(partial,99);insert(partial-604800,99);
  flow(current,8);flow(prior,0);
  const view=await read();
  const [s,gate]=view.evidence.traffic!.series;
  expect(view.evidence.traffic?.windowSeconds).toBe(35*3600);
  expect(s.current).toMatchObject({validSeconds:720,unknownSeconds:90,personMinutes:10,p95People:2});
  expect(s.current.meanPeople).toBeCloseTo(600/720);
  expect(s.current.occupiedPercent).toBeCloseTo(300/720*100);
  expect(s.previous.personMinutes).toEqual(30);
  expect(s.matched).toMatchObject({current:{meanPeople:2,validSeconds:300},previous:{meanPeople:1}});
  expect(s.hours.map(h=>[h.hour,h.metrics.meanPeople])).toEqual([[0,600/420],[1,0]]);
  expect(gate.current).toMatchObject({entries:8,exits:1,uncertain:2,personMinutes:null});
  expect(gate.previous.entries).toBe(0);
  expect(collectB1Claims(view,"overview").find(c=>c.id.startsWith("traffic:"))?.observation).toContain("两期均有记录的相同 5 分钟");
  expect(JSON.stringify(view.evidence.traffic)).not.toContain("private_");
});

it("全时空场是有效证据。未知、缺测、改版、其他门店和机位均不能补零或合并",async()=>{
  insert(current,0);insert(current+300,0,0,300);
  for (const field of ["area","revision","shop","camera","source","quality"]){
    insert(prior,9);
    db.exec(`UPDATE zone_occupancy_5m SET ${field}='other' WHERE rowid=last_insert_rowid()`);
  }
  const view=await read(),s=view.evidence.traffic!.series[0];
  expect(s.current).toMatchObject({meanPeople:0,p95People:0,validSeconds:300,occupiedPercent:0,unknownSeconds:300});
  expect(s.previous).toMatchObject({meanPeople:null,p95People:null,occupiedPercent:null,personMinutes:null});
  expect(s.matched).toBeUndefined();
  const observations = collectB1Claims(view,"overview").filter(c=>c.id.startsWith("traffic:"));
  expect(observations).toHaveLength(1);
  expect(observations[0].observation).toContain("平均 0 人");
  expect(observations[0].observation).toContain("无法比较");
  db.exec("DROP TABLE zone_occupancy_5m");
  expect(readB1Evidence(shop,"week",now).traffic).toEqual({status:"unavailable",series:[],windowSeconds:35*3600});
});

it("刷新 Host 时只投影本店匿名汇总，未结束桶、其他修订、关联字段与旧表不外发。缺库不残留旧结果",()=>{
  insert(current,0);insert(prior,3);flow(current,4);insert(current+35*3600,77);
  insert(prior+3600,9);
  db.exec("UPDATE zone_occupancy_5m SET revision=6 WHERE rowid=last_insert_rowid()");
  const target=join(dir,"b1.sqlite");
  const refresh=()=>refreshShopSnapshot(join(dir,"shops.sqlite"),target,id);
  refresh();
  const host=new DatabaseSync(target,{readOnly:true});
  try {
    const rows=host.prepare("SELECT * FROM zone_occupancy_5m ORDER BY start_utc").all();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({local_date:"2026-12-07",local_hour:0,zone_label:"试衣区",valid_seconds:300,empty_seconds:300});
    expect(JSON.stringify(rows)).not.toMatch(/private_|polygon|trackId/);
    expect(host.prepare("SELECT * FROM entrance_flow_5m").get()).toMatchObject({entries:4,exits:1});
    db.exec("DROP TABLE entrance_flow_5m");refresh();
    expect(host.prepare("SELECT * FROM zone_occupancy_5m").all()).toHaveLength(0);
    expect(host.prepare("SELECT available FROM coverage WHERE source_name='entrance_flow_5m'").get()?.available).toBe(0);
  } finally {host.close();}
});

it("展示别名贯通门店客流、诊断依据和旧 Host 快照，原始键仅用于匹配", async()=>{
  insert(current,2);flow(current,4);
  const target=join(dir,"existing.sqlite");
  const refresh=()=>refreshShopSnapshot(join(dir,"shops.sqlite"),target,id);
  refresh();
  const old = new DatabaseSync(target);
  old.exec("ALTER TABLE zone_occupancy_5m DROP COLUMN camera_name; ALTER TABLE entrance_flow_5m DROP COLUMN camera_name");
  old.close();
  withShopDb(store=>{
    store.exec("CREATE TABLE monitor_trees(shop TEXT,owner TEXT,payload TEXT);CREATE TABLE monitor_zone_names(shop TEXT,owner TEXT,camera TEXT,source TEXT,revision INTEGER,zone TEXT,name TEXT)");
    store.prepare("INSERT INTO monitor_trees VALUES(?,?,?)").run(id,owner,JSON.stringify({
      version:1,groups:[],devices:[{id:"lobby",name:"门厅",number:1,hidden:false,groupId:null}],
    }));
    const add=store.prepare("INSERT INTO monitor_zone_names VALUES(?,?,?,?,?,?,?)");
    add.run(id,owner,"lobby","private_source",7,"z","中岛");
    add.run(id,owner,"lobby","private_source",9,"z","其他修订");
    add.run(id,"other","lobby","private_source",7,"z","其他商户");
  });
  const view=await read();
  const s=view.evidence.traffic!.series[0];
  expect(s).toMatchObject({cameraName:"门厅",label:"中岛",revision:7,current:{meanPeople:2}});
  const claims=collectB1Claims(view,"overview").filter(c=>c.id.startsWith("traffic:"));
  expect(claims[0].observation).toContain("门厅 · 中岛");
  expect(claims[0].action.href).toBe("#b1-traffic");
  refresh();
  const host=new DatabaseSync(target,{readOnly:true});
  try {
    expect(host.prepare("SELECT camera_id,camera_name,zone_label FROM zone_occupancy_5m").get())
      .toEqual({camera_id:"lobby",camera_name:"门厅",zone_label:"中岛"});
    expect(host.prepare("SELECT camera_name FROM entrance_flow_5m").get()?.camera_name).toBe("门厅");
  } finally {host.close();}
});

it("跨店汇总为同名机位保留各自的别名、区域、核定修订和观测时长", () => {
  const second = createShop(owner, {name:"另一家", category:"restaurant"}).merchant.id;
  const ids = [id, second];
  withShopDb(store => {
    store.prepare("INSERT INTO monitor_analytics VALUES(?,?,?,?)")
      .run(second, owner, JSON.stringify({version:7, cameras:[camera]}), "private_binding");
    store.exec("CREATE TABLE monitor_trees(shop TEXT,owner TEXT,payload TEXT)");
    for (const [index, shopId] of ids.entries()) {
      store.prepare("INSERT INTO monitor_trees VALUES(?,?,?)").run(shopId, owner, JSON.stringify({
        version:1, groups:[], devices:[{id:"lobby", name:"机位"+index, number:1, hidden:false, groupId:null}],
      }));
    }
  });
  insert(current, 2);
  flow(current, 4);
  insert(current, 3, 120);
  db.prepare("UPDATE zone_occupancy_5m SET shop=? WHERE rowid=last_insert_rowid()").run(second);
  insert(current+35*3600, 99);
  flow(current, 6);
  db.prepare("UPDATE entrance_flow_5m SET shop=? WHERE rowid=last_insert_rowid()").run(second);
  const target = join(dir,"group.sqlite");
  refreshGroupSnapshot(join(dir,"shops.sqlite"),target,ids,groupScopeKey(owner,ids));
  const host = new DatabaseSync(target,{readOnly:true});
  try {
    expect(host.prepare("SELECT shop_id,camera_name,revision,quality,valid_seconds FROM zone_occupancy_5m ORDER BY camera_name").all())
      .toEqual([{shop_id:id,camera_name:"机位0",revision:7,quality:"main",valid_seconds:300},
        {shop_id:second,camera_name:"机位1",revision:7,quality:"main",valid_seconds:120}]);
    expect(host.prepare("SELECT shop_id,camera_name,entries FROM entrance_flow_5m ORDER BY camera_name").all())
      .toEqual([{shop_id:id,camera_name:"机位0",entries:4},{shop_id:second,camera_name:"机位1",entries:6}]);
  } finally {host.close();}
});

it("仅有未确认过线或不足五分钟时，保留原始依据但不生成经营结论",async()=>{
  insert(current,3,130);
  flow(current,0);
  db.exec("UPDATE entrance_flow_5m SET exits=0");
  let view=await read();
  expect(view.evidence.traffic!.series[1].current).toMatchObject({uncertain:2,entries:0,exits:0});
  expect(collectB1Claims(view,"overview").filter(c=>c.id.startsWith("traffic:"))).toEqual([]);
  flow(current+300,3);
  view=await read();
  const evidence=collectB1Claims(view,"overview").filter(c=>c.id.startsWith("traffic:"));
  expect(evidence).toHaveLength(1);
  expect(evidence[0].observation).toContain("已确认进店 3 人次");
  expect(evidence[0].observation).toContain("部分进出方向无法确认");
  expect(evidence[0].observation).not.toContain("方向未确认 4 人次");
});

it("监控采集和经营快照均区分实际空场、零有效时长与异常观测",
  /** 在真实监控库写入空场与无效行，再核对工作台、已导出快照和经营工具中的有效分母。 */
  (): void => {
    insert(current, 0);
    insert(current + 300, 0, 0, 300);
    insert(current + 600, 99, 200, 101);
    insert(current + 900, 99);
    db.exec("UPDATE zone_occupancy_5m SET occupied_seconds=NULL WHERE rowid=last_insert_rowid()");
    insert(current + 1200, 1);
    db.exec("UPDATE zone_occupancy_5m SET person_seconds=1 WHERE rowid=last_insert_rowid()");
    flow(current, 9);
    db.exec("UPDATE entrance_flow_5m SET entries=-1");
    const evidence = readB1Evidence(shop, "week", now).traffic;
    expect(evidence?.series[0].current).toMatchObject({ meanPeople: 0, validSeconds: 300, unknownSeconds: 300 });
    const target = join(dir, "empty.sqlite");
    refreshShopSnapshot(join(dir, "shops.sqlite"), target, id);
    using snapshot = new DatabaseSync(target);
    expect(snapshot.prepare("SELECT COUNT(*) AS n FROM zone_occupancy_5m").get()?.n).toBe(2);
    const shops = new Map([[id, "当期门店"]]), window = diagnosisWindows("week", now).current;
    expect(JSON.parse(trafficSummary(snapshot, shops, window, true))).toMatchObject({
      status: "partial", data: [{ 平均在场人数: 0, 有人时段占比: 0, 观测分钟: 5, 按小时: [{ 平均在场人数: 0 }] }],
    });
    expect(JSON.parse(entranceFlow(snapshot, shops, window))).toMatchObject({ status: "unavailable", data: [] });
    snapshot.exec("UPDATE zone_occupancy_5m SET person_seconds=NULL WHERE valid_seconds>0");
    expect(JSON.parse(trafficSummary(snapshot, shops, window, true))).toMatchObject({ status: "unavailable", data: [] });
  },
);

it("部分查询超出监控快照时标记缺测，空窗不会向前借用区间",
  /** 用快照导出边界前后两条记录验证裁剪和覆盖说明，另核对不含任何完整五分钟的窗口。 */
  (): void => {
    const boundary = Date.parse(diagnosisWindows("lastWeek", now).previous.start) / 1000;
    insert(boundary - 300, 99);
    insert(boundary, 4);
    const target = join(dir, "edge.sqlite");
    refreshShopSnapshot(join(dir, "shops.sqlite"), target, id);
    using snapshot = new DatabaseSync(target, { readOnly: true });
    const shops = new Map([[id, "当期门店"]]);
    const window = { start: "2026-11-22T23:55:00+08:00", end: "2026-11-23T00:05:00+08:00", label: "边界" };
    expect(JSON.parse(trafficSummary(snapshot, shops, window, false))).toMatchObject({
      status: "partial", data: [{ 平均在场人数: 4, 观测分钟: 5, 按小时: [] }],
      limitations: expect.arrayContaining([expect.stringContaining("超出监控快照范围")]),
      coverage: { 门店: [{ 查询时段: expect.stringContaining("00:05:00") }] },
    });
    const short = { ...window, start: "2026-11-23T00:00:00.001+08:00" };
    expect(JSON.parse(trafficSummary(snapshot, shops, short, false))).toMatchObject({
      status: "unavailable", data: [], coverage: { 门店: [{ 查询时段: null }] },
    });
  },
);

it("跨店比较保留各店覆盖，缺测门店不能从同名机位借用记录",
  /** 导出两家门店的真实快照，只有第一家配置监控，核对可比行、缺店说明与对外字段。 */
  (): void => {
    const other = createShop(owner, { name: "缺测门店", category: "restaurant" }).merchant.id;
    const shops = new Map([[id, "当期门店"], [other, "缺测门店"]]), ids = [...shops.keys()];
    insert(current, 3);
    insert(prior, 1);
    const target = join(dir, "missing.sqlite");
    refreshGroupSnapshot(join(dir, "shops.sqlite"), target, ids, groupScopeKey(owner, ids));
    using snapshot = new DatabaseSync(target, { readOnly: true });
    const windows = diagnosisWindows("week", now);
    const receipt = compareTraffic(snapshot, shops, windows.current, windows.previous);
    expect(JSON.parse(receipt)).toMatchObject({
      status: "partial", data: [{ 门店: "当期门店", 共同观测分钟: 5, 变化人数: 2 }],
      coverage: { 门店: [
        { 门店: "当期门店", 状态: "ready", 查询时段: expect.stringContaining("12/07"), 对比时段: expect.stringContaining("11/30") },
        { 门店: "缺测门店", 状态: "unavailable" },
      ] },
    });
    expect(receipt).not.toMatch(/camera_id|private_|lobby|revision|zone_id/);
    for (const shopId of ids) expect(receipt).not.toContain(shopId);
  },
);
