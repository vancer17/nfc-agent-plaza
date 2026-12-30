// @vitest-environment node
/** 跨店授权与导出回归。使用独立的业务库和只读分析文件核对归属、覆盖与可见内容。 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { groupScopeKey, refreshGroupSnapshot } from "./group-snapshot";
import { refreshShopSnapshot } from "./shop-snapshot";

const shops = ["one", "two"];
const scopeKey = groupScopeKey("private-owner", shops);
let dir: string, source: string, file: string, db: DatabaseSync;
beforeEach(
  /** 使用同一经营者名下的两家门店和一间无权访问的店铺作为对照。 */
  (): void => {
    dir = mkdtempSync(join(tmpdir(), "b1-group-"));
    source = join(dir, "shops.sqlite");
    file = join(dir, "group.sqlite");
    db = new DatabaseSync(source);
    db.exec(`CREATE TABLE shops(id TEXT PRIMARY KEY, owner TEXT, config TEXT);
      CREATE TABLE store_visits(id TEXT, shop TEXT, opened TEXT, point TEXT, card TEXT);
      CREATE TABLE b1_inputs(shop TEXT, kind TEXT, window TEXT, payload TEXT);`);
    for (const id of [...shops, "other"]) {
      const config = { merchant:{ name:id, categoryLabel:"餐饮", address:"", businessHours:"" }, photos:[{category:"门面",takenOn:"2026-12-01"}] };
      db.prepare("INSERT INTO shops VALUES (?,?,?)").run(id, id === "other" ? "another" : "private-owner", JSON.stringify(config));
      db.prepare("INSERT INTO store_visits VALUES (?,?,?,?,'card-a')").run("private-" + id, id, "2026-12-06T18:00:00Z", "入口");
    }
    db.exec("INSERT INTO store_visits VALUES ('private-2','two','2026-12-06T18:05:00Z','入口','card-a')");
  },
);
afterEach(
  /** 释放本例的临时 SQLite 与快照目录。 */
  (): void => {
    db.close();
    rmSync(dir, { recursive:true, force:true });
  },
);

it("同名点位按门店汇总，所有业务表保留归属、统一截止时刻和分店缺测信息",
  /** 同名入口分别统计，来源是否接入与所选时段有无记录分开核对。 */
  (): void => {
    expect(groupScopeKey("private-owner", ["two", "one"])).toEqual(scopeKey);
    expect(groupScopeKey("another", shops)).not.toEqual(scopeKey);
    /** 保持范围不变，在每次修改来源后导出。 */
    const refresh = (): void => refreshGroupSnapshot(source, file, shops, scopeKey);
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
      const tables = snapshot.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
      for (const { name } of tables) {
        expect(snapshot.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='shop_id'").get(name)).toBeDefined();
      }
      expect(readFileSync(file).includes("private-")).toBe(false);
      db.exec("DELETE FROM store_visits WHERE shop='two'");
      refresh();
      expect(snapshot.prepare("SELECT shop_id FROM entry_activity").all()).toEqual([{ shop_id:"one" }]);
      expect(snapshot.prepare("SELECT available FROM coverage WHERE source_name='entry_activity' AND shop_id='two'").get()?.available).toBe(1);
    } finally { snapshot.close(); }
  },
);

it("拒绝更换经营者或范围、错用单店库，导出失败后不残留半成品",
  /** 在原文件上连续尝试越权或错误的导出，比较原始字节保证全部回滚。 */
  (): void => {
    refreshGroupSnapshot(source, file, shops, scopeKey);
    const original = readFileSync(file);
    for (const ids of [[], ["one", "one"], ["one", "other"], ["one", "missing"], ["two"]]) {
      /** 不能使用原范围键缩减或替换集合。 */
      const mismatch = (): void => refreshGroupSnapshot(source, file, ids, scopeKey);
      expect(mismatch).toThrow();
    }
    /** 即使范围键正确，缺少门店也必须终止。 */
    const incomplete = (): void => refreshGroupSnapshot(source, file, ["two"], groupScopeKey("private-owner", ["two"]));
    /** 其他经营者不能复用当前经营者的文件。 */
    const foreign = (): void => refreshGroupSnapshot(source, file, ["other"], groupScopeKey("another", ["other"]));
    /** 单店文件与跨店文件不可互换。 */
    const wrongType = (): void => refreshShopSnapshot(source, file, "one", "private-owner");
    /** 业务库不可作为导出目标。 */
    const overwrite = (): void => refreshGroupSnapshot(source, source, shops, scopeKey);
    expect(incomplete).toThrow("已变更");
    expect(foreign).toThrow("其他门店范围");
    expect(wrongType).toThrow("其他数据库");
    expect(overwrite).toThrow("分开");
    db.exec("DELETE FROM store_visits; UPDATE shops SET config='invalid' WHERE id='two'");
    /** 第一店已导出后第二店失败，也不得呈现半份快照。 */
    const broken = (): void => refreshGroupSnapshot(source, file, shops, scopeKey);
    expect(broken).toThrow();
    expect(readFileSync(file).equals(original)).toBe(true);
  },
);

it("导出命令只允许本轮经营者的单店或完整集合，归属变化拒绝旧范围",
  /** 使用与线上相同的独立导出进程，不继承调用方账号配置。 */
  (): void => {
    /** 直接校验被授权范围，输出仅含范围标识。 */
    function exportSnapshot(scope: string): unknown {
      return JSON.parse(execFileSync(process.execPath,
        ["scripts/b1-worker/export-snapshot.mjs", "--scope", scope, "--out", join(dir, scope + ".sqlite")],
        { encoding: "utf8", stdio: "pipe", env: { NODE_ENV: "production", SHOP_DATA_DIR: dir, B1_SNAPSHOT_OWNER: "private-owner" } }));
    }
    expect(exportSnapshot(scopeKey)).toEqual({ scope: scopeKey });
    expect(exportSnapshot("one")).toEqual({ scope: "one" });
    /** 其他经营者的门店不能用单店参数绕过授权。 */
    const foreign = (): unknown => exportSnapshot("other");
    expect(foreign).toThrow("门店不在当前经营范围内");
    db.exec("UPDATE shops SET owner='new-owner' WHERE id='two'");
    /** 原集合键不能继续读已转出的门店。 */
    const stale = (): unknown => exportSnapshot(scopeKey);
    expect(stale).toThrow("经营范围");
  },
);

it("跨店经营资料不包含单店登记地址、位置或相册信息",
  /** 同时检查跨店概况和快照原始字节，避免私有内容留在不能直接查阅的 SQLite 数据页。 */
  (): void => {
    db.prepare("UPDATE shops SET config=json_set(config,'$.merchant.address',?) WHERE id='one'").run("登记地址样本");
    db.prepare("INSERT INTO b1_inputs VALUES ('one','location','profile',?)")
      .run(JSON.stringify({ label: "私有入口样本", latitude: 31, longitude: 121 }));
    refreshGroupSnapshot(source, file, shops, scopeKey);
    using group = new DatabaseSync(file, { readOnly: true });
    expect(group.prepare("SELECT shop_name,registered_address FROM store_profile WHERE shop_id='one'").get())
      .toEqual({ shop_name: "one", registered_address: null });
    const bytes = readFileSync(file);
    for (const text of ["登记地址样本", "私有入口样本", "门面"]) expect(bytes.includes(text)).toBe(false);
    expect(group.prepare("SELECT COUNT(*) AS n FROM entry_activity").get()?.n).toBe(2);
  },
);

it("跨店任务按北京时间保存启动与实际提交日期，保留各店归属",
  /** 同一任务在午夜前后相继启动与提交，快照不能改写为同一日期。 */
  (): void => {
    db.exec(`CREATE TABLE a1_task_starts(visit TEXT, shop TEXT, started TEXT, origin TEXT);
      CREATE TABLE store_feedback(visit TEXT, shop TEXT, payload TEXT);
      INSERT INTO a1_task_starts VALUES ('private-one','one','2026-12-07T15:59:00Z','point');
      INSERT INTO store_feedback VALUES ('private-one','one','{"submitted":"2026-12-07T16:00:00Z"}')`);
    refreshGroupSnapshot(source, file, shops, scopeKey);
    using snapshot = new DatabaseSync(file, { readOnly: true });
    expect(snapshot.prepare("SELECT shop_id,local_start_date,local_submit_date FROM task_activity").all())
      .toEqual([{ shop_id: "one", local_start_date: "2026-12-07", local_submit_date: "2026-12-08" }]);
  },
);
