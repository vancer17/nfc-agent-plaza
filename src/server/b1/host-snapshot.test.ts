/** 回归单店导出；防止跨店数据、入口身份和顾客正文进入分析 Host。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { wgs84ToGcj02 } from "../../../third-party/site-selection/geo";
import { refreshShopSnapshot } from "./host-snapshot";

it("区分真实触点访问、缺失经营数据和零值，同一文件只能绑定一店", () => {
  const dir = mkdtempSync(join(tmpdir(),"b1-single-store-"));
  const source = join(dir,"source.sqlite"), target = join(dir,"snapshot.sqlite");
  const db = new DatabaseSync(source);
  try {
    db.exec(`CREATE TABLE shops(id TEXT,owner TEXT,config TEXT);
      CREATE TABLE store_visits(id TEXT,shop TEXT,opened TEXT,point TEXT);
      CREATE TABLE b1_inputs(shop TEXT,kind TEXT,window TEXT,payload TEXT);`);
    for (const id of ["first","second"]) {
      db.prepare("INSERT INTO shops VALUES (?,?,?)").run(id,"unpublished-owner-"+id,JSON.stringify({
        merchant:{name:id,categoryLabel:"餐饮",address:"",businessHours:""},photos:[]
      }));
    }
    db.exec(`INSERT INTO store_visits VALUES ('private-visit','first','2026-12-06T17:10:00Z','门口'),
      ('other-visit','second','2026-12-05T12:00:00Z','其他店点位')`);
    refreshShopSnapshot(source,target,"first");
    const read = new DatabaseSync(target,{readOnly:true});
    try {
      expect(read.prepare("SELECT * FROM entry_activity").all()).toEqual([{local_date:"2026-12-07",local_hour:1,point_label:"门口",entry_visits:1}]);
      expect(read.prepare("SELECT available,observation_count FROM coverage WHERE source_name='member_activity'").get()).toEqual({available:0,observation_count:0});
      expect(read.prepare("SELECT * FROM merchant_measures").all()).toEqual([]);
      const guide = read.prepare("SELECT business_definition FROM metric_definitions WHERE table_name=?");
      expect(String(guide.get("photo_inventory")?.business_definition)).toContain("仅属于该会话");
      expect(String(guide.get("store_profile")?.business_definition)).toContain("地图数据不能计量实际进店客流");
      expect(read.prepare("SELECT name FROM sqlite_master WHERE name IN ('store_visits','shops','store_feedback')").all()).toEqual([]);
      expect(() => refreshShopSnapshot(source,target,"second")).toThrow("其他门店");
      const payload = {scope:"午市",previous:[8,4],current:[0,3],estimated:false};
      db.prepare("INSERT INTO b1_inputs VALUES ('first','staffing',?,?)").run("2026-11-01/2026-11-08/2026-11-08/2026-11-15",JSON.stringify(payload));
      refreshShopSnapshot(source,target,"first");
      expect(read.prepare("SELECT amount,business_scope,unit FROM merchant_measures WHERE measure='已完成订单' AND period='current'").get()).toEqual({amount:0,business_scope:"午市",unit:"单"});
      expect(read.prepare("SELECT COUNT(*) n FROM entry_activity").get()?.n).toBe(1);
      expect(read.prepare("SELECT shop_name FROM store_profile").get()?.shop_name).toBe("first");
    } finally {read.close();}
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});

it("单店快照保留登记地址，入口用统一的 WGS84；正式入口优先于私有旧位置", () => {
  const dir = mkdtempSync(join(tmpdir(),"b1-pin-snapshot-"));
  const source = join(dir,"source.sqlite"), target = join(dir,"snapshot.sqlite");
  const db = new DatabaseSync(source);
  try {
    db.exec("CREATE TABLE shops(id TEXT,owner TEXT,config TEXT); CREATE TABLE b1_inputs(shop TEXT,kind TEXT,window TEXT,payload TEXT);");
    const location = {latitude:31.0,longitude:121.0,label:"旧标注"};
    const wgs = {lat:30.153,lng:120.263};
    const gcj = wgs84ToGcj02(wgs.lat,wgs.lng);
    const merchant = {name:"测试餐厅",categoryLabel:"餐饮",address:"新区沿街商铺",businessHours:""};
    const config = {merchant,photos:[]};
    db.prepare("INSERT INTO shops VALUES (?,?,?)").run("one","owner",JSON.stringify(config));
    db.prepare("INSERT INTO b1_inputs VALUES ('one','location','profile',?)").run(JSON.stringify(location));
    refreshShopSnapshot(source,target,"one");
    const read = new DatabaseSync(target,{readOnly:true});
    try {
      const profile = read.prepare("SELECT registered_address,merchant_confirmed_location,confirmed_latitude,confirmed_longitude FROM store_profile");
      expect(profile.get()).toEqual({registered_address:merchant.address,merchant_confirmed_location:location.label,confirmed_latitude:31,confirmed_longitude:121});
      const mapPin = {...gcj,crs:"gcj02",label:"已确认南门",source:"amap"};
      db.prepare("UPDATE shops SET config=? WHERE id='one'").run(JSON.stringify({...config,merchant:{...merchant,mapPin}}));
      refreshShopSnapshot(source,target,"one");
      const row = profile.get()!;
      expect(row).toMatchObject({registered_address:merchant.address,merchant_confirmed_location:mapPin.label});
      expect(row.confirmed_latitude).toBeCloseTo(wgs.lat,6);
      expect(row.confirmed_longitude).toBeCloseTo(wgs.lng,6);
    } finally {read.close();}
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});
