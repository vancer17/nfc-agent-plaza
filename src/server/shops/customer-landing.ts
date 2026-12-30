/** 顾客首页只读取已发布门店的公开标识、店名和地址，不需要实体点位或某项服务已开通。 */
import type { DatabaseSync } from "node:sqlite";
import { withShopDb } from "./database";

/** 地址与门店主页一致，便于顾客区分同名分店。 */
interface StorefrontSummary {
  id: string;
  name: string;
  address: string;
}

/** 选店前不创建线上入口，也不加载店内配置和点位信息。 */
export function listOpenStorefronts(): StorefrontSummary[] {
  return withShopDb(
    /** 仅返回登记归属且当前处于发布状态的门店。 */
    (db: DatabaseSync) => db.prepare(`
      SELECT id, json_extract(config, '$.merchant.name') AS name,
             coalesce(json_extract(config, '$.merchant.address'), '') AS address
      FROM shops
      WHERE owner IS NOT NULL AND json_extract(config, '$.status') = 'active'
      ORDER BY name COLLATE NOCASE, address, id
    `).all().map(
      /** SQLite 查询结果只保留选店所需的文本字段。 */
      ({ id, name, address }): StorefrontSummary => ({ id: String(id), name: String(name), address: String(address) }),
    ),
  );
}
