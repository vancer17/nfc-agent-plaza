// @vitest-environment node
/** B1 单店快照在独立 SQLite 中核对当前归属、匿名汇总、隐私与经营补录。 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { refreshShopSnapshot } from "./shop-snapshot";

it("单店快照只保留获准的经营汇总和登记地址，缺失来源与真实零值分别处理",
  /** 在同一份源库中加入其他门店、私有位置、相册和顾客原文，并核对快照的表及实际字节。 */
  (): void => {
    const dir = mkdtempSync(join(tmpdir(), "b1-single-store-"));
    const source = join(dir, "source.sqlite"), target = join(dir, "snapshot.sqlite");
    try {
      using db = new DatabaseSync(source);
      db.exec(`CREATE TABLE shops(id TEXT,owner TEXT,config TEXT);
        CREATE TABLE store_visits(id TEXT,shop TEXT,opened TEXT,point TEXT,card TEXT);
        CREATE TABLE store_feedback(visit TEXT,shop TEXT,payload TEXT);
        CREATE TABLE b1_inputs(shop TEXT,kind TEXT,window TEXT,payload TEXT);`);
      for (const id of ["first", "second"]) {
        db.prepare("INSERT INTO shops VALUES (?,?,?)").run(id, "owner-" + id, JSON.stringify({
          merchant: { name: id, categoryLabel: "餐饮", address: "公开地址", businessHours: "",
            mapPin: { label: "正式入口标注", lat: 31, lng: 121 } }, photos: [{ category: "相册分类" }],
        }));
      }
      db.exec(`INSERT INTO store_visits VALUES ('private-visit','first','2026-12-06T17:10:00Z','门口','private-card'),
        ('other-visit','second','2026-12-05T12:00:00Z','其他店点位','private-card2');
        INSERT INTO store_feedback VALUES ('private-visit','first','{"submitted":"2026-12-06T17:15:00Z","score":1,"content":"顾客私有原文"}');
        INSERT INTO b1_inputs VALUES ('first','location','profile','{"label":"私有位置标注","latitude":31,"longitude":121}');`);
      refreshShopSnapshot(source, target, "first", "owner-first");
      using snapshot = new DatabaseSync(target, { readOnly: true });
      expect(snapshot.prepare("SELECT * FROM entry_activity").all()).toEqual([
        { local_date: "2026-12-07", local_hour: 1, point_label: "门口", entry_visits: 1 },
      ]);
      expect(snapshot.prepare("SELECT * FROM feedback_activity").all()).toEqual([
        { local_date: "2026-12-07", feedback_type: "顾客原文", submissions: 1 },
      ]);
      expect(snapshot.prepare("SELECT available FROM coverage WHERE source_name='member_activity'").get()?.available).toBe(0);
      expect(snapshot.prepare("SELECT * FROM merchant_measures").all()).toEqual([]);
      expect(snapshot.prepare("SELECT registered_address FROM store_profile").get()?.registered_address).toBe("公开地址");
      const bytes = readFileSync(target);
      for (const text of ["photo_inventory", "metric_definitions", "confirmed_latitude", "confirmed_longitude",
        "merchant_confirmed_location", "相册分类", "私有位置标注", "正式入口标注", "其他店点位", "顾客私有原文",
        "private-visit", "private-card", "owner-first", "store_visits", "store_feedback"]) expect(bytes.includes(text)).toBe(false);
      /** 经营者无权读取目标门店。 */
      const forbidden = (): void => refreshShopSnapshot(source, target, "first", "owner-second");
      /** 已核实另一间店的经营者也不可将其数据写入原文件。 */
      const cross = (): void => refreshShopSnapshot(source, target, "second", "owner-second");
      expect(forbidden).toThrow("门店不在");
      expect(cross).toThrow("其他门店");
      expect(readFileSync(target).equals(bytes)).toBe(true);
      const payload = { scope: "午市", previous: [8, 4], current: [0, 3], estimated: false };
      db.prepare("INSERT INTO b1_inputs VALUES ('first','staffing',?,?)")
        .run("2026-11-01/2026-11-08/2026-11-08/2026-11-15", JSON.stringify(payload));
      refreshShopSnapshot(source, target, "first", "owner-first");
      expect(snapshot.prepare(`SELECT amount,business_scope,unit FROM merchant_measures
        WHERE measure='已完成订单' AND period='current'`).get()).toEqual({ amount: 0, business_scope: "午市", unit: "单" });
      expect(snapshot.prepare("SELECT COUNT(*) n FROM entry_activity").get()?.n).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  },
);
