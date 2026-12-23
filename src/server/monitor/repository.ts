/** 门店监控的设备与视频墙布局。只保存机位别名绑定，媒体地址和凭据留在设备私有配置。 */
import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { monitorConfigSchema, type MonitorConfig } from "@/domain/monitor";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";

/** 监控配置独立于门店对外资料，每个经营范围下的门店只保存一份带版本的配置。 */
export function withMonitorDb<T>(run: (db: DatabaseSync) => T): T {
  return withShopDb(db => {
    db.exec(`CREATE TABLE IF NOT EXISTS monitor_configs (
      shop TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      owner TEXT NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (shop, owner)
    )`);
    return run(db);
  });
}

/** 在当前连接中区分无权访问与尚未配置。读取已有配置时只接受当前领域契约。 */
export function currentConfig(db: DatabaseSync, owner: string, shopId: string): MonitorConfig {
  const row = db.prepare(`SELECT m.payload FROM shops s
    LEFT JOIN monitor_configs m ON m.shop = s.id AND m.owner = s.owner
    WHERE s.id = ? AND s.owner = ?`).get(shopId, owner);
  if (!row) throw new ShopError(404, "找不到可管理的门店。");
  if (row.payload === null) return { version: 0, cameras: [], layout: 2, order: [] };
  return monitorConfigSchema.parse(JSON.parse(String(row.payload)));
}

/** 供配置和播放接口读取本店最后保存的机位与布局。 */
export function readMonitorConfig(owner: string, shopId: string): MonitorConfig {
  return withMonitorDb(db => currentConfig(db, owner, shopId));
}

/** 以客户端读取时的版本做并发检查，在同一写事务中更新机位和画面顺序。 */
export function saveMonitorConfig(owner: string, shopId: string, config: MonitorConfig): MonitorConfig {
  return withMonitorDb(db => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = currentConfig(db, owner, shopId);
      if (current.version !== config.version) {
        throw new ShopError(409, "监控配置已更新，请重新载入后再保存。");
      }
      const next = { ...config, version: current.version + 1 };
      db.prepare(`INSERT INTO monitor_configs (shop, owner, payload) VALUES (?, ?, ?)
        ON CONFLICT(shop, owner) DO UPDATE SET payload = excluded.payload`)
        .run(shopId, owner, JSON.stringify(next));
      db.exec("COMMIT");
      return next;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}
