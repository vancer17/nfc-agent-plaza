// @vitest-environment node
/** 跨店授权与导出回归。使用独立的业务库和只读分析文件核对归属、覆盖与可见内容。 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { groupScopeKey, ownerGroupKey, refreshGroupSnapshot } from "./group-snapshot";
import { refreshShopSnapshot } from "./host-snapshot";

const shops = ["one", "two"];
const scopeKey = groupScopeKey("private-owner", shops);
const bindingKey = ownerGroupKey("private-owner");
let dir: string, source: string, file: string, db: DatabaseSync;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "b1-group-"));
  source = join(dir, "shops.sqlite");
  file = join(dir, "group.sqlite");
  db = new DatabaseSync(source);
  db.exec(`CREATE TABLE shops(id TEXT PRIMARY KEY, owner TEXT, config TEXT);
    CREATE TABLE store_visits(id TEXT, shop TEXT, opened TEXT, point TEXT);
    CREATE TABLE b1_inputs(shop TEXT, kind TEXT, window TEXT, payload TEXT);`);
  for (const id of [...shops, "other"]) {
    const config = { merchant:{ name:id, categoryLabel:"餐饮", address:"", businessHours:"" }, photos:[{category:"门面",takenOn:"2026-12-01"}] };
    db.prepare("INSERT INTO shops VALUES (?,?,?)").run(id, id === "other" ? "another" : "private-owner", JSON.stringify(config));
    db.prepare("INSERT INTO store_visits VALUES (?,?,?,?)").run("private-" + id, id, "2026-12-06T18:00:00Z", "入口");
  }
  db.exec("INSERT INTO store_visits VALUES ('private-2','two','2026-12-06T18:05:00Z','入口')");
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive:true, force:true });
});

it("同名点位按门店汇总，所有业务表保留归属、统一截止时刻和分店缺测信息", () => {
  expect(groupScopeKey("private-owner", ["two", "one"])).toEqual(scopeKey);
  expect(groupScopeKey("another", shops)).not.toEqual(scopeKey);
  const refresh = () => refreshGroupSnapshot(source, file, shops, scopeKey);
  refresh();
  const snapshot = new DatabaseSync(file, {readOnly:true});
  try {
    expect(snapshot.prepare("PRAGMA application_id").get()?.application_id).toBe(0x42314752);
    expect(snapshot.prepare("SELECT DISTINCT scope_key FROM store_profile").all()).toEqual([{ scope_key: scopeKey }]);
    expect(snapshot.prepare("SELECT DISTINCT refreshed_at_utc FROM store_profile").all()).toHaveLength(1);
    expect(snapshot.prepare("SELECT shop_id, point_label, entry_visits FROM entry_activity ORDER BY shop_id").all())
      .toEqual([{shop_id:"one", point_label:"入口", entry_visits:1}, {shop_id:"two", point_label:"入口", entry_visits:2}]);
    expect(snapshot.prepare("SELECT shop_id, available FROM coverage WHERE source_name='zone_occupancy_5m' ORDER BY shop_id").all())
      .toEqual([{shop_id:"one", available:0}, {shop_id:"two", available:0}]);
    const tables = snapshot.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name<>'metric_definitions'").all();
    for (const { name } of tables) {
      expect(snapshot.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='shop_id'").get(name)).toBeDefined();
    }
    expect(snapshot.prepare("SELECT * FROM metric_definitions WHERE table_name='store_profile'").all()).toHaveLength(1);
    expect(readFileSync(file).includes("private-")).toBe(false);
    db.exec("DELETE FROM store_visits WHERE shop='two'");
    refresh();
    expect(snapshot.prepare("SELECT shop_id FROM entry_activity").all()).toEqual([{ shop_id:"one" }]);
    expect(snapshot.prepare("SELECT observation_count FROM coverage WHERE source_name='entry_activity' AND shop_id='two'").get()?.observation_count).toBe(0);
  } finally { snapshot.close(); }
});

it("拒绝更换经营者或范围、错用单店库，导出失败后不残留半成品", () => {
  refreshGroupSnapshot(source, file, shops, scopeKey);
  const original = readFileSync(file);
  for (const ids of [[], ["one", "one"], ["one", "other"], ["one", "missing"], ["two"]]) {
    expect(() => refreshGroupSnapshot(source, file, ids, scopeKey)).toThrow();
  }
  expect(() => refreshGroupSnapshot(source, file, ["two"], groupScopeKey("private-owner", ["two"]))).toThrow("已变更");
  expect(() => refreshGroupSnapshot(source, file, ["other"], groupScopeKey("another", ["other"]))).toThrow("其他门店范围");
  expect(() => refreshShopSnapshot(source, file, "one")).toThrow("其他数据库");
  expect(() => refreshGroupSnapshot(source, source, shops, scopeKey)).toThrow("分开");
  db.exec("DELETE FROM store_visits; UPDATE shops SET config='invalid' WHERE id='two'");
  expect(() => refreshGroupSnapshot(source, file, shops, scopeKey)).toThrow();
  expect(readFileSync(file).equals(original)).toBe(true);
});

it("按经营者绑定的专用库随授权范围增减，拒绝旧会话范围、跨经营者、漏店或切换绑定模式", () => {
  const refresh = (ids: string[], key = groupScopeKey("private-owner", ids)) =>
    refreshGroupSnapshot(source, file, ids, key, bindingKey);
  refresh(shops);
  const host = new DatabaseSync(file, { readOnly:true });
  try {
    const read = () => host.prepare("SELECT shop_id FROM store_profile ORDER BY shop_id").all().map(row=>row.shop_id);
    expect(read()).toEqual(shops);
    expect(host.prepare("SELECT DISTINCT scope_key FROM store_profile").all()).toEqual([{scope_key:bindingKey}]);
    expect(() => refreshGroupSnapshot(source, file, shops, scopeKey)).toThrow("其他门店范围");
    expect(() => refreshGroupSnapshot(source, file, shops, scopeKey, ownerGroupKey("another"))).toThrow("不匹配");
    db.exec("INSERT INTO shops SELECT 'new', owner, config FROM shops WHERE id='one'");
    const expanded = [...shops, "new"];
    expect(() => refresh(shops)).toThrow("已变更");
    expect(() => refresh(expanded, scopeKey)).toThrow("不匹配");
    expect(() => refresh(["one","two","other"])).toThrow("已变更");
    expect(read()).toEqual(shops);
    refresh(expanded);
    expect(read()).toEqual(["new","one","two"]);
    db.exec("UPDATE shops SET owner='another' WHERE id='two'");
    expect(() => refresh(expanded)).toThrow("已变更");
    refresh(["one", "new"]);
    expect(read()).toEqual(["new","one"]);
    expect(host.prepare("SELECT DISTINCT shop_id FROM entry_activity").all()).toEqual([{shop_id:"one"}]);
  } finally {host.close();}
});

it("本机导出命令采用工作台的经营者范围，自动生成跨店标识，其他经营者的门店不能单独导出", () => {
  function exportSnapshot(...args: string[]) {
    const result = execFileSync(process.execPath,
      ["--experimental-transform-types", "scripts/b1-host-policy/export_snapshot.mjs", ...args],
      { encoding: "utf8", stdio: "pipe", env: { ...process.env, SHOP_DATA_DIR:dir, DEMO_MERCHANT_OWNER:"private-owner" } });
    return JSON.parse(result);
  }
  expect(exportSnapshot("--list")).toEqual({scopeKey, bindingKey, shopIds:shops});
  expect(exportSnapshot("--group", "--out", file)).toMatchObject({scopeKey, shopIds:shops, dataFile:file});
  expect(exportSnapshot("--owner-group", "--out", join(dir, "owner.sqlite"))).toMatchObject({scopeKey, bindingKey, shopIds:shops});
  expect(() => exportSnapshot("--group","--owner-group","--out",file)).toThrow("请使用");
  expect(() => exportSnapshot("--shop","other","--out",join(dir,"other.sqlite"))).toThrow("门店不在当前经营范围内");
  const one = join(dir,"one.sqlite");
  expect(exportSnapshot("--shop","one","--out",one)).toMatchObject({shopId:"one",dataFile:one});
  db.exec(`CREATE TABLE users(username TEXT, owner_key TEXT); INSERT INTO users VALUES ('store-b','another')`);
  expect(exportSnapshot("--list", "--username", "store-b")).toMatchObject({shopIds:["other"]});
  expect(() => exportSnapshot("--list", "--username", "unknown")).toThrow("未找到指定的正式账号");
  expect(() => exportSnapshot("--shop","one","--out",one,"--username","store-b")).toThrow("门店不在当前经营范围内");
});

it("跨店分析文件保留门店经营维度，不携带单店定位、住址或相册资料",
  /** 用登记地址和经营者补充位置建立单店对照，再核对实际交付给跨店 Host 的文件。 */
  (): void => {
    db.prepare("UPDATE shops SET config=json_set(config,'$.merchant.address',?) WHERE id='one'").run("登记地址样本");
    db.prepare("INSERT INTO b1_inputs VALUES ('one','location','profile',?)")
      .run(JSON.stringify({ label: "私有入口样本", latitude: 31, longitude: 121 }));
    const single = join(dir, "single.sqlite");
    refreshShopSnapshot(source, single, "one");
    using own = new DatabaseSync(single, { readOnly: true });
    expect(own.prepare("SELECT registered_address,merchant_confirmed_location FROM store_profile").get())
      .toEqual({ registered_address: "登记地址样本", merchant_confirmed_location: "私有入口样本" });
    expect(own.prepare("SELECT COUNT(*) AS n FROM photo_inventory").get()?.n).toBe(1);
    refreshGroupSnapshot(source, file, shops, scopeKey);
    using group = new DatabaseSync(file, { readOnly: true });
    expect(group.prepare(`SELECT shop_name,registered_address,merchant_confirmed_location,
      confirmed_latitude,confirmed_longitude FROM store_profile WHERE shop_id='one'`).get())
      .toEqual({ shop_name: "one", registered_address: null, merchant_confirmed_location: null,
        confirmed_latitude: null, confirmed_longitude: null });
    expect(group.prepare("SELECT COUNT(*) AS n FROM photo_inventory").get()?.n).toBe(0);
    expect(group.prepare("SELECT COUNT(*) AS n FROM entry_activity").get()?.n).toBe(2);
  },
);

it("同一跨店数据源重新导出时升级主库任务提交日期，保持各店记录归属",
  /** 从缺少提交日期的旧表刷新，核对连接内同名临时表不会遮蔽主库升级。 */
  (): void => {
    refreshGroupSnapshot(source, file, shops, scopeKey);
    using snapshot = new DatabaseSync(file);
    snapshot.exec("ALTER TABLE task_activity DROP COLUMN local_submit_date");
    db.exec(`CREATE TABLE a1_task_starts(visit TEXT, shop TEXT, started TEXT, origin TEXT);
      CREATE TABLE store_feedback(visit TEXT, shop TEXT, payload TEXT);
      INSERT INTO a1_task_starts VALUES ('private-one','one','2026-12-07T15:59:00Z','point');
      INSERT INTO store_feedback VALUES ('private-one','one','{"submitted":"2026-12-07T16:00:00Z"}')`);
    refreshGroupSnapshot(source, file, shops, scopeKey);
    expect(snapshot.prepare("SELECT shop_id,local_start_date,local_submit_date FROM task_activity").all())
      .toEqual([{ shop_id: "one", local_start_date: "2026-12-07", local_submit_date: "2026-12-08" }]);
  },
);
