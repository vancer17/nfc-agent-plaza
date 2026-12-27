/** 监控与经营诊断共用的展示数据。只用稳定编号关联，不读取地址或设备密钥。 */
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { analysisZoneSchema, type AnalysisRule } from "../../domain/monitor-analytics";
import { defaultCameraName, monitorTreeSchema, type MonitorTree } from "../../domain/monitor-tree";

const archive = z.strictObject({
  ...monitorTreeSchema.shape,
  // 撤下的视频源仍保留手动命名和树中位置。
  devices: z.array(monitorTreeSchema.shape.devices.element),
});

function exists(db: DatabaseSync, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}

export function savedTree(db: DatabaseSync, owner: string, shop: string): MonitorTree {
  const row = exists(db, "monitor_trees") &&
    db.prepare("SELECT payload FROM monitor_trees WHERE shop=? AND owner=?").get(shop, owner);
  return row ? archive.parse(JSON.parse(String(row.payload))) : { version: 0, groups: [], devices: [] };
}

/** 编号只在初次登记时分配。工作台可登记新设备，诊断和 Host 只读，旧库按相同顺序回退。 */
export function cameraNames(
  db: DatabaseSync, owner: string, shop: string, ids: string[], tree: MonitorTree, register = false,
) {
  const numbers = new Map<string, number>();
  const table = "monitor_camera_numbers";
  if (exists(db, table)) {
    for (const row of db.prepare("SELECT camera,number FROM monitor_camera_numbers WHERE shop=? AND owner=?").all(shop, owner)) {
      numbers.set(String(row.camera), Number(row.number));
    }
  }
  const known = new Map(tree.devices.map(d => [d.id, d.name]));
  const missing = [...new Set([...known.keys(), ...ids])].filter(id => !numbers.has(id));
  if (register && missing.length) {
    db.exec(`CREATE TABLE IF NOT EXISTS monitor_camera_numbers (
      shop TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE, owner TEXT NOT NULL, camera TEXT NOT NULL,
      number INTEGER NOT NULL CHECK (number > 0), PRIMARY KEY (shop,owner,camera), UNIQUE(shop,owner,number))`);
    // 单条写入内分配，避免并发首次加载抢占同一编号。
    const add = db.prepare(`INSERT INTO monitor_camera_numbers(shop,owner,camera,number)
      SELECT ?,?,?,coalesce(max(number),0)+1 FROM monitor_camera_numbers WHERE shop=? AND owner=?
      ON CONFLICT(shop,owner,camera) DO NOTHING`);
    const find = db.prepare("SELECT number FROM monitor_camera_numbers WHERE shop=? AND owner=? AND camera=?");
    for (const id of missing) {
      add.run(shop, owner, id, shop, owner);
      numbers.set(id, Number(find.get(shop, owner, id)!.number));
    }
  } else if (missing.length) {
    let last = Math.max(0, ...numbers.values());
    for (const id of missing) numbers.set(id, ++last);
  }
  return new Map(ids.map(id => {
    const number = numbers.get(id)!;
    return [id, { number, name: known.get(id) ?? defaultCameraName(number) }];
  }));
}

/** 区域显示名独立于分析进程使用的原始规则。仅覆盖同源、同修订、同一区域。 */
export function displayRules(db: DatabaseSync, owner: string, shop: string, rules: AnalysisRule[]): AnalysisRule[] {
  if (!exists(db, "monitor_zone_names")) return rules;
  const names = new Map<string, string>();
  for (const row of db.prepare("SELECT camera,source,revision,zone,name FROM monitor_zone_names WHERE shop=? AND owner=?").all(shop, owner)) {
    names.set([row.camera,row.source,row.revision,row.zone].join("/"), analysisZoneSchema.shape.label.parse(row.name));
  }
  return rules.map(rule => ({
    ...rule,
    zones: rule.zones.map(zone => {
      const label = names.get([rule.cameraId,rule.sourceId,rule.revision,zone.key].join("/"));
      return label ? { ...zone, label } : zone;
    }),
  }));
}

/** 调用方在标定保存事务内同时递增并发版本。未编辑的停用机位仍保留原名。 */
export function saveZoneNames(
  db: DatabaseSync, owner: string, shop: string, stored: AnalysisRule[], requested: AnalysisRule[],
) {
  const changes = stored.flatMap((rule, i) => {
    const labels = new Map(requested[i].zones.map(z => [z.key, z.label]));
    return rule.zones.flatMap(zone => {
      const name = labels.get(zone.key);
      return !name || zone.label === name ? [] : [[shop, owner, rule.cameraId, rule.sourceId, rule.revision, zone.key, name]];
    });
  });
  if (!changes.length && !exists(db, "monitor_zone_names")) return;
  db.exec(`CREATE TABLE IF NOT EXISTS monitor_zone_names (
    shop TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE, owner TEXT NOT NULL, camera TEXT NOT NULL,
    source TEXT NOT NULL, revision INTEGER NOT NULL, zone TEXT NOT NULL, name TEXT NOT NULL,
    PRIMARY KEY (shop,owner,camera,source,revision,zone))`);
  const clear = db.prepare("DELETE FROM monitor_zone_names WHERE shop=? AND owner=? AND camera=?");
  for (const rule of stored) clear.run(shop, owner, rule.cameraId);
  const insert = db.prepare("INSERT INTO monitor_zone_names(shop,owner,camera,source,revision,zone,name) VALUES(?,?,?,?,?,?,?)");
  for (const row of changes) insert.run(...row);
}
