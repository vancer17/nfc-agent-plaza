/** 门店自建的设备树与布局、边缘视频源、客流标定独立保存。 */
import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { cameraNames, savedTree } from "./display";
import type { MonitorTree } from "@/domain/monitor-tree";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import type { PrivateMonitorConfig } from "./config";

/** 用户主动保存时才建立分组及设备偏好。 */
function storedTree(db: DatabaseSync, owner: string, shopId: string): MonitorTree {
  if (!db.prepare("SELECT 1 FROM shops WHERE id=? AND owner=?").get(shopId, owner)) {
    throw new ShopError(404, "找不到可管理的门店。");
  }
  return savedTree(db, owner, shopId);
}

function inventory(db: DatabaseSync, owner: string, shop: string, auth: PrivateMonitorConfig, tree: MonitorTree) {
  const ids = auth.sources.filter(s => s.shopId === shop && s.enabled).map(s => s.cameraId);
  return cameraNames(db, owner, shop, ids, tree, true);
}

/** 保留手动排序，仅把新出现的机位按清单顺序追加到根节点。 */
export function readMonitorTree(owner: string, shopId: string, auth: PrivateMonitorConfig): MonitorTree {
  return withShopDb(db => currentTree(db, owner, shopId, auth));
}

export function currentTree(db: DatabaseSync, owner: string, shopId: string, auth: PrivateMonitorConfig): MonitorTree {
  const stored = storedTree(db, owner, shopId);
  const pending = inventory(db, owner, shopId, auth, stored);
  const devices = stored.devices.flatMap(device => {
    const current = pending.get(device.id);
    pending.delete(device.id);
    return current ? [{ ...device, ...current }] : [];
  });
  for (const [id, details] of pending) devices.push({ id, ...details, groupId: null, hidden: false });
  return { ...stored, devices };
}

/** 用户编辑全树时保留离线清单项原有的位置和偏好。原组已删除时恢复到根节点。 */
function keepWithdrawn(stored: MonitorTree, next: MonitorTree): MonitorTree {
  const devices = next.devices.slice();
  const enabled = new Set(devices.map(device => device.id));
  const groups = new Set(next.groups.map(group => group.id));
  for (const [index, device] of stored.devices.entries()) {
    if (enabled.has(device.id)) continue;
    const groupId = device.groupId && groups.has(device.groupId) ? device.groupId : null;
    devices.splice(index, 0, { ...device, groupId });
  }
  return { ...next, devices };
}

/** 设备树只允许修改当前有权查看的机位，使用独立的并发版本避免旧窗口覆盖更新。 */
export function saveMonitorTree(
  owner: string, shopId: string, auth: PrivateMonitorConfig, input: MonitorTree,
): MonitorTree {
  return withShopDb(db => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const stored = storedTree(db, owner, shopId);
      if (stored.version !== input.version) throw new ShopError(409, "设备树已更新，请重新载入后再保存。");
      const numbers = inventory(db, owner, shopId, auth, stored);
      const pending = new Set(numbers.keys());
      if (input.devices.some(device => !pending.delete(device.id)) || pending.size) {
        throw new ShopError(422, "机位与当前视频源不匹配，请刷新后再保存。");
      }
      const tree = { ...input, version: stored.version + 1,
        devices: input.devices.map(d => ({ ...d, number: numbers.get(d.id)!.number })),
      };
      db.exec(`CREATE TABLE IF NOT EXISTS monitor_trees (
        shop TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
        owner TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (shop, owner)
      )`);
      db.prepare(`INSERT INTO monitor_trees(shop,owner,payload) VALUES(?,?,?)
        ON CONFLICT(shop,owner) DO UPDATE SET payload=excluded.payload`)
        .run(shopId, owner, JSON.stringify(keepWithdrawn(stored, tree)));
      db.exec("COMMIT");
      return tree;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}
