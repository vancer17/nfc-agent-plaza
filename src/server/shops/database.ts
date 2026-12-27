/** 工作台、账号与门店共用的数据库入口。 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getServerRuntimeConfig } from "@/config/runtime";

/** 门店数据和图片与 A2 顾客个人素材分别持久保存。 */
export function shopDataRoot(): string {
  const root = getServerRuntimeConfig().storage.shopDataDir;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

/** 回滚本次配置、点位、媒体校验涉及的所有数据库修改。 */
export function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 初始化并升级门店关系表，补齐配置字段时保留门店归属、实体卡号和访问记录。 */
function initializeShopSchema(db: DatabaseSync): void {
  if (Number(db.prepare("PRAGMA user_version").get()?.user_version) >= 3) return;
  db.exec("PRAGMA journal_mode=WAL");
  transaction(db, () => {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (version < 1) {
      db.exec(`CREATE TABLE IF NOT EXISTS shops (id TEXT PRIMARY KEY, owner TEXT, config TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS shops_owner ON shops(owner);
        CREATE TABLE IF NOT EXISTS shop_points (card TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id),
          point TEXT NOT NULL, UNIQUE(shop_id,point));`);
      db.exec(`UPDATE shops SET config=json_set(config, '$.enabledApps',
        json(CASE WHEN owner IS NOT NULL AND json_extract(config,'$.status') IN ('active','paused') THEN '["a1"]' ELSE '[]' END),
        '$.a2SamplePack', null, '$.version', json_extract(config,'$.version')+1) WHERE json_type(config,'$.enabledApps') IS NULL;`);
    }
    if (version < 2) {
      db.exec(`CREATE TABLE IF NOT EXISTS shop_storefront_entries (
        shop_id TEXT PRIMARY KEY REFERENCES shops(id), card TEXT NOT NULL UNIQUE REFERENCES shop_points(card));`);
      // 旧访问保持点位来源；线上入口在本版本之后才会产生。
      const visitColumns = db.prepare("PRAGMA table_info(store_visits)").all();
      if (visitColumns.length && !visitColumns.some(column => column.name === "source")) {
        db.exec("ALTER TABLE store_visits ADD COLUMN source TEXT NOT NULL DEFAULT 'point' CHECK(source IN ('point','store_link'))");
      }
      db.exec("PRAGMA user_version=2");
    }
    if (version < 3) {
      // 商户归属键与内容归属键可不同。仅新建表，既有门店、标定及历史统计不改写。
      db.exec(`CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE UNIQUE, display_name TEXT NOT NULL,
        owner_key TEXT NOT NULL UNIQUE, content_owner TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL, recovery_hash TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_sessions (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE, device_name TEXT NOT NULL,
        created_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_user ON user_sessions(user_id,expires_at);
      CREATE TABLE IF NOT EXISTS auth_attempts (
        key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires_at INTEGER NOT NULL
      );
      PRAGMA user_version=3;`);
    }
  });
}

/** 每次打开短连接时检查版本；新库只创建表，升级在一个写事务中完成。 */
export function withShopDb<T>(run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(shopDataRoot(), "shops.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
    initializeShopSchema(db);
    return run(db);
  } finally { db.close(); }
}

