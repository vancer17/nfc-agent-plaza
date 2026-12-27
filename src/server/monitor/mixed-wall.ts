/** 所有门店只合并显示偏好。单店来源、设备树、标定和历史统计仍由原仓储维护。 */
import "server-only";
import type { DatabaseSync } from "node:sqlite";
import {
  defaultLayout, mixedMonitorLayoutSchema, wallKey,
  type MonitorCamera, type MonitorLayoutInput, type MonitorSource,
} from "@/domain/monitor";
import type { MonitorTree } from "@/domain/monitor-tree";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { listMonitorSources } from "./access";
import type { PrivateMonitorConfig } from "./config";
import { currentConfig, monitorWrite } from "./repository";
import { currentTree } from "./tree";

/** 初次上墙按各店单店顺序交替取一台，避免第一家店的机位占满首页。 */
function interleave(orders: string[][]) {
  const result: string[] = [];
  for (let index = 0; orders.some(order => order.length > index); index++) {
    for (const order of orders) if (order[index]) result.push(order[index]);
  }
  return result;
}

function snapshot(db: DatabaseSync, owner: string, auth: PrivateMonitorConfig) {
  const shops = db.prepare("SELECT id,json_extract(config,'$.merchant.name') AS name FROM shops WHERE owner=? ORDER BY rowid DESC")
    .all(owner);
  if (!shops.length) throw new ShopError(404, "找不到可管理的门店。");
  const cameras: MonitorCamera[] = [], sources: MonitorSource[] = [];
  const tree: MonitorTree = { version: 0, groups: [], devices: [] };
  const orders: string[][] = [], unavailableShops: string[] = [];
  const visible = new Set<string>();
  for (const row of shops) {
    const shop = String(row.id);
    const key = (id: string) => wallKey(shop, id);
    tree.groups.push({ id: shop, name: String(row.name), parentId: null });
    try {
      const config = currentConfig(db, owner, shop, auth);
      const local = currentTree(db, owner, shop, auth);
      const aliases = listMonitorSources(shop, auth, config);
      for (const camera of config.cameras) {
        cameras.push({ ...camera, id: key(camera.id), sourceId: key(camera.sourceId) });
      }
      for (const source of aliases) sources.push({ ...source, id: key(source.id) });
      for (const group of local.groups) {
        tree.groups.push({ ...group, id: key(group.id), parentId: group.parentId ? key(group.parentId) : shop });
      }
      for (const device of local.devices) {
        const id = key(device.id);
        if (!device.hidden) visible.add(id);
        tree.devices.push({ ...device, id, groupId: device.groupId ? key(device.groupId) : shop });
      }
      const order = config.order.map(key);
      orders.push(order.filter(id => visible.has(id)).concat(order.filter(id => !visible.has(id))));
    } catch {
      // 某店的存量布局或树不可用，其他门店仍可播放。禁止用不完整清单覆盖已保存布局。
      unavailableShops.push(shop);
    }
  }
  db.exec("CREATE TABLE IF NOT EXISTS monitor_mixed_layouts (owner TEXT PRIMARY KEY,payload TEXT NOT NULL)");
  const row = db.prepare("SELECT payload FROM monitor_mixed_layouts WHERE owner=?").get(owner);
  const saved = row ? mixedMonitorLayoutSchema.parse(JSON.parse(String(row.payload))) : undefined;
  const pending = new Set(interleave(orders));
  const kept = saved?.order.filter(id => pending.delete(id)) ?? [];
  const config = {
    version: saved?.version ?? 0, layout: saved?.layout ?? defaultLayout(visible.size),
    order: kept.concat([...pending]), cameras,
  };
  return { config, tree, sources, unavailableShops };
}

export function mixedWall(owner: string, auth: PrivateMonitorConfig, input?: MonitorLayoutInput) {
  if (!input) return withShopDb(db => snapshot(db, owner, auth));
  return monitorWrite(db => {
    const wall = snapshot(db, owner, auth);
    if (wall.unavailableShops.length) throw new ShopError(409, "部分门店暂不可用，请稍后保存布局。");
    if (input.version !== wall.config.version) throw new ShopError(409, "监控布局已更新，请刷新后再保存。");
    const pending = new Set(wall.config.order);
    if (input.order.some(id => !pending.delete(id)) || pending.size) {
      throw new ShopError(422, "画面顺序与当前视频源不匹配，请刷新后再保存。");
    }
    const layout = { version: input.version + 1, layout: input.layout, order: input.order };
    db.prepare(`INSERT INTO monitor_mixed_layouts(owner,payload) VALUES(?,?)
      ON CONFLICT(owner) DO UPDATE SET payload=excluded.payload`).run(owner, JSON.stringify(layout));
    return { ...wall, config: { ...wall.config, ...layout } };
  });
}
