/** 顾客默认入口。只判断是否有唯一公开门店，不读取商家私有配置或创建点位。 */
import type { DatabaseSync } from "node:sqlite";
import { withShopDb } from "./database";

/** 单店可直达，多店只提示顾客使用点位码，未发布时显示空状态。 */
type CustomerLanding = { kind: "single"; storeId: string } | { kind: "multiple" } | { kind: "empty" };

/** 按已归属、已发布的门店决定首页。即使未开通任何应用，已发布门店仍有主页。 */
export function customerLanding(): CustomerLanding {
  return withShopDb(
    /** 只读前两个编号就能区分唯一门店与多店，无须向浏览器下发目录。 */
    (db: DatabaseSync): CustomerLanding => {
      const rows = db.prepare(`SELECT id FROM shops
        WHERE owner IS NOT NULL AND json_extract(config,'$.status')='active' LIMIT 2`).all();
      if (!rows.length) return { kind: "empty" };
      if (rows.length > 1) return { kind: "multiple" };
      return { kind: "single", storeId: String(rows[0].id) };
    },
  );
}
