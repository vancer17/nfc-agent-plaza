/**
 * 本地经营身份与边缘授权的 SQLite 存储。签发工具和应用共用同一个私有目录与事务边界。
 * 本模块也由 Node 在安装时直接加载，不依赖 Next.js 或浏览器请求。
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** 可信外部入口、主机限定 Cookie 及私有数据库。 */
export interface LocalConfig {
  origin: string;
  secure: boolean;
  cookie: string;
  database: string;
}

/** 只有显式演示部署和独立测试可使用旧的共享身份。任何残缺的本地配置仍须验证身份。 */
export function localAccounts(): boolean {
  return process.env.MERCHANT_ACCESS_DIR !== undefined || process.env.MERCHANT_ORIGIN !== undefined ||
    (process.env.MERCHANT_DEMO !== "1" && process.env.NODE_ENV !== "test");
}

/** 校验受信来源及目录权限，禁止通过请求头选择站点或数据库。 */
export function localConfig(): LocalConfig {
  const dir = process.env.MERCHANT_ACCESS_DIR;
  const source = process.env.MERCHANT_ORIGIN;
  if (!source || !dir || !isAbsolute(dir) || !URL.canParse(source)) throw new Error("缺少本地工作台配置");
  const { origin, protocol, hostname } = new URL(source);
  const secure = protocol === "https:";
  const path = lstatSync(/*turbopackIgnore: true*/ dir);
  if (origin !== source || !(secure || (protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname))) ||
      !path.isDirectory() || path.uid !== process.getuid?.() || (path.mode & 0o077))
    throw new Error("请核对可信站点和账号库目录权限");
  return { origin, secure, cookie: secure ? "__Host-plazaAccount" : "plazaAccountLocal", database: join(dir, "monitor.sqlite") };
}

/** 只持久化高熵随机令牌的摘要，密码另走专用慢哈希。 */
export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** 数据库仅由安装 CLI 创建，Web 进程遇到缺失、权限或版本异常时停止授权。 */
export function withAccounts<T>(action: (db: DatabaseSync) => T, init = false): T {
  const { database } = localConfig();
  const file = lstatSync(/*turbopackIgnore: true*/ database, { throwIfNoEntry: false });
  if (file ? !file.isFile() || file.uid !== process.getuid?.() || file.nlink !== 1 || (file.mode & 0o077) : !init)
    throw new Error("本地账号库未安装或权限错误");
  const db = new DatabaseSync(database, { timeout: 500, enableForeignKeyConstraints: true });
  try {
    if (init) chmodSync(/*turbopackIgnore: true*/ database, 0o600);
    return action(db);
  } finally {
    db.close();
  }
}

/** 权限修改、旧会话撤销和审计在同一提交中生效。不跨异步操作持锁。 */
export function atomic<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = run();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 升级旧库时，将旧版明确的通道上限独立保留。门店成员关系及角色变更均不能覆盖此上限。 */
function upgradeTables(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS account_camera_limits (
    user_id TEXT NOT NULL REFERENCES account_users(id) ON DELETE CASCADE,
    shop TEXT NOT NULL, channels TEXT NOT NULL CHECK(json_type(channels)='array'),
    PRIMARY KEY(user_id,shop))`);
  if (db.prepare("SELECT 1 FROM pragma_table_info('account_scopes') WHERE name='channels'").get()) {
    // 旧账号已获监控权限时，空名单亦代表明确拒绝。尚无监控权限的空名单是旧表占位。
    db.exec(`INSERT INTO account_camera_limits(user_id,shop,channels)
        SELECT s.user_id,s.shop,s.channels FROM account_scopes s JOIN account_users u ON u.id=s.user_id
        WHERE json_array_length(s.channels)>0 OR EXISTS(
          SELECT 1 FROM json_each(u.permissions) WHERE value='monitor.view'
        );
      ALTER TABLE account_scopes DROP COLUMN channels;`);
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('account_sessions') WHERE name='verified_at'").get())
    db.exec("ALTER TABLE account_sessions ADD COLUMN verified_at INTEGER");
}

/** 停写升级时原地迁移，保留登录、已有口令与恢复凭据，不签发初始化授权。 */
export function upgradeInstallation(): void {
  const { origin } = localConfig();
  withAccounts(/** 仅允许升级现有实例。 */ (db): void => atomic(db, /** 原子检查并升级。 */ (): void => {
    if (!db.prepare("SELECT 1 FROM account_organizations WHERE origin=?").get(origin))
      throw new Error("请确认当前工作台的安装状态及来源");
    upgradeTables(db);
    if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("账号库外键检查未通过");
  }));
}

/** 本机一次性初始化。再次运行只能轮换未使用的引导凭据，已初始化时拒绝覆盖。 */
export function prepareInstallation(): string {
  const { origin } = localConfig();
  const code = randomBytes(24).toString("base64url");
  return withAccounts(/** 建表和签发单次凭据不可分割。 */ (db): string => atomic(db, /** 初始化独立账号表与通道限制。 */ (): string => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS account_bootstrap (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), origin TEXT NOT NULL,
        proof TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS account_organizations (
        owner TEXT PRIMARY KEY, content_owner TEXT NOT NULL, origin TEXT NOT NULL UNIQUE,
        founder TEXT NOT NULL UNIQUE, recovery TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS account_users (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES account_organizations(owner),
        username TEXT NOT NULL, login TEXT NOT NULL UNIQUE, password TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin','staff')), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
        permissions TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS account_scopes (
        user_id TEXT NOT NULL REFERENCES account_users(id) ON DELETE CASCADE,
        shop TEXT NOT NULL, PRIMARY KEY(user_id,shop));
      CREATE TABLE IF NOT EXISTS account_sessions (
        id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL REFERENCES account_users(id) ON DELETE CASCADE,
        created INTEGER NOT NULL, seen INTEGER NOT NULL, expires INTEGER NOT NULL, absolute INTEGER NOT NULL,
        trusted INTEGER NOT NULL CHECK(trusted IN (0,1)), device TEXT NOT NULL, verified_at INTEGER);
      CREATE INDEX IF NOT EXISTS account_sessions_user ON account_sessions(user_id);
      CREATE TABLE IF NOT EXISTS account_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
        kind TEXT NOT NULL, target TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS account_attempts (
        key TEXT PRIMARY KEY, until INTEGER NOT NULL, attempts INTEGER NOT NULL);
    `);
    if (db.prepare("SELECT 1 FROM account_organizations").get()) throw new Error("工作台已初始化");
    upgradeTables(db);
    db.prepare("INSERT OR REPLACE INTO account_bootstrap VALUES(1,?,?,?)").run(origin, digest(code), Date.now() + 15 * 60000);
    return code;
  }), true);
}
