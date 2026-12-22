/**
 * 门店监控授权库。商家账户与监控桥共享私有 SQLite，由本机配置决定允许访问的网关。
 * 现场安装及独立演示仍可使用一次性配对。浏览器凭据只保存摘要。
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { DeviceAction } from "@/domain/monitor";

const slug = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
const binding = z
  .object({
    shop: z.string().regex(/^[A-Za-z0-9_-]{1,90}$/),
    edgeShop: slug,
    gateway: slug,
    socket: z.string().max(107).refine(isAbsolute),
    channels: z.array(slug).min(1).max(64),
    heat: z.boolean(),
    manage: z.boolean(),
    operate: z.boolean().optional(),
    install: z.boolean().default(false),
  })
  .strict();
/** 本机管理员授予的单店绑定，禁止通过 HTTP 指定本地路径和上游标识。 */
export type MonitorGrant = z.input<typeof binding>;
/** 已在工作台检查过的账户权限，还须与本机配置的权限上限求交集。 */
export interface AccountPolicy {
  sessionId: string;
  userId: string;
  channels: string[] | null;
  analyze?: boolean;
  heat: boolean;
  manage: boolean;
  actions: DeviceAction[];
}

/** 单店可见范围与有效期。账户预览还将登录与本机绑定版本固定到本次请求。 */
export type MonitorSession = z.infer<typeof binding> & {
  expiresAt: number;
  account?: { sessionId: string; bindingId: string; proof: string; actions: DeviceAction[]; analyze?: boolean };
};
/** 单个受信站点的私有存储位置，只有本机回环调试允许明文。 */
export type MonitorConfig = { origin: string; database: string; secure: boolean };

/** 未显式配置、目录权限不符或来源不受信时关闭真实预览。 */
export function monitorConfig(): MonitorConfig | null {
  const path = process.env.MONITOR_ACCESS_DIR ?? process.env.MERCHANT_ACCESS_DIR;
  const source = process.env.MONITOR_ORIGIN ?? process.env.MERCHANT_ORIGIN;
  if ((process.env.MERCHANT_ACCESS_DIR && process.env.MERCHANT_ACCESS_DIR !== path) ||
      (process.env.MERCHANT_ORIGIN && process.env.MERCHANT_ORIGIN !== source)) return null;
  if (!path || !source || !isAbsolute(path) || !URL.canParse(source)) return null;
  const { origin, protocol, hostname } = new URL(source);
  const secure = protocol === "https:";
  if (
    source !== origin ||
    !(secure || (protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(hostname)))
  )
    return null;
  try {
    const dir = lstatSync(/*turbopackIgnore: true*/ path, { throwIfNoEntry: false });
    if (!dir?.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077) return null;
  } catch {
    return null;
  }
  return { origin, secure, database: join(path, "monitor.sqlite") };
}

/** 在流量受限的本机库内执行短语句，不持锁等待网络。仅本机管理员可在绑定或签发时建库。 */
function withMonitorDb<T>(config: MonitorConfig, action: (db: DatabaseSync) => T, init = false): T {
  const file = lstatSync(/*turbopackIgnore: true*/ config.database, { throwIfNoEntry: false });
  if (file ? !file.isFile() || file.uid !== process.getuid?.() || file.nlink !== 1 || (file.mode & 0o077) : !init)
    throw new Error("监控授权库尚未初始化或路径无效");
  const db = new DatabaseSync(config.database, { timeout: 250 });
  try {
    if (init) chmodSync(/*turbopackIgnore: true*/ config.database, 0o600);
    if (init)
      db.exec(`CREATE TABLE IF NOT EXISTS grants (
      id TEXT PRIMARY KEY, origin TEXT NOT NULL, shop TEXT NOT NULL, binding TEXT NOT NULL,
      code TEXT, redeem_by INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      token TEXT UNIQUE, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monitor_bindings (
      origin TEXT NOT NULL, shop TEXT NOT NULL, id TEXT NOT NULL UNIQUE, binding TEXT NOT NULL,
      PRIMARY KEY (origin,shop)
    );
    CREATE TABLE IF NOT EXISTS monitor_previews (
      session_id TEXT NOT NULL REFERENCES account_sessions(id) ON DELETE CASCADE,
      origin TEXT NOT NULL, shop TEXT NOT NULL, binding_id TEXT NOT NULL, binding TEXT NOT NULL,
      PRIMARY KEY (session_id,origin,shop)
    );
    CREATE TABLE IF NOT EXISTS labels (
      shop TEXT NOT NULL, edge TEXT NOT NULL, gateway TEXT NOT NULL, devices TEXT NOT NULL,
      PRIMARY KEY (shop,edge,gateway)
    );`);
    return action(db);
  } finally {
    db.close();
  }
}

/** 随机凭证不落盘，摘要只用于等值查找。 */
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** 本机管理员登记已核准的网关和通道。重新绑定会轮换版本，使旧订阅无法继续交付。 */
export function bindMonitor(config: MonitorConfig, input: MonitorGrant): void {
  const data = binding.parse(input);
  if (data.install || new Set(data.channels).size !== data.channels.length) throw new Error("门店绑定参数无效");
  withMonitorDb(config, /** 本地部署写入真实来源上限，Web 端无写入入口。 */ (db): void => {
    db.prepare(`INSERT INTO monitor_bindings(origin,shop,id,binding) VALUES(?,?,?,?)
      ON CONFLICT(origin,shop) DO UPDATE SET id=excluded.id,binding=excluded.binding`)
      .run(config.origin, data.shop, randomBytes(16).toString("hex"), JSON.stringify(data));
  }, true);
}

/** 仅解除工作台到网关的映射，保留摄像头本身的授权和采集状态。 */
export function unbindMonitor(config: MonitorConfig, shop: string): boolean {
  return withMonitorDb(config, /** 只修改当前受信站点。 */ (db): boolean =>
    db.prepare("DELETE FROM monitor_bindings WHERE origin=? AND shop=?").run(config.origin, shop).changes === 1);
}

/** 读取受信绑定，不接受旧配对中的来源作为长期配置。 */
function readBinding(db: DatabaseSync, origin: string, shop: string): { id: string; scope: z.infer<typeof binding> } | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitor_bindings'").get()) return null;
  const row = db.prepare("SELECT id,binding FROM monitor_bindings WHERE origin=? AND shop=?").get(origin, shop);
  if (!row || typeof row.id !== "string" || typeof row.binding !== "string") return null;
  const scope = binding.parse(JSON.parse(row.binding));
  return !scope.install && scope.shop === shop ? { id: row.id, scope } : null;
}

/** 管理员分配权限时只展示已登记的通道编号，绝不返回实际设备地址和套接字。 */
export function boundChannels(shop: string): string[] {
  const config = monitorConfig();
  if (!config || !lstatSync(/*turbopackIgnore: true*/ config.database, { throwIfNoEntry: false })) return [];
  return withMonitorDb(config, /** 未绑定的门店没有可分配通道。 */ (db): string[] =>
    readBinding(db, config.origin, shop)?.scope.channels ?? []);
}

/** 将工作台权限限制在本机网关允许的范围内。各个标签可同时访问不同门店。 */
export function accountPreview(config: MonitorConfig, shop: string, policy: AccountPolicy): MonitorSession | null {
  return withMonitorDb(config, /** 续租和逐帧回退使用只读查询。首次授权及绑定变化时才写入工作台的预览范围。 */ (db): MonitorSession | null => {
    const source = readBinding(db, config.origin, shop);
    if (!source) return null;
    const { scope } = source;
    const channels = scope.channels.filter(/** 管理员可访问被批准的全量范围。 */ (id): boolean =>
      policy.channels === null || policy.channels.includes(id));
    if (!channels.length) return null;
    const actions = scope.operate ? policy.actions : [];
    const preview = {
      ...scope, channels, actions, heat: scope.heat && policy.heat, analyze: policy.analyze === true,
      manage: scope.manage && policy.manage, operate: actions.length > 0,
    };
    const projected = JSON.stringify(preview);
    const criteria = `FROM account_sessions s JOIN monitor_bindings b ON b.origin=? AND b.shop=? AND b.id=?
      WHERE s.id=? AND s.user_id=? AND s.expires>? AND s.absolute>?`;
    const params = [config.origin, shop, source.id, policy.sessionId, policy.userId];
    const row = db.prepare(`SELECT s.token,s.expires,
      EXISTS(SELECT 1 FROM monitor_previews p WHERE p.session_id=s.id AND p.origin=b.origin
        AND p.shop=b.shop AND p.binding_id=b.id AND p.binding=?) AS ready ${criteria}`)
      .get(projected, ...params, Date.now(), Date.now());
    if (!row || typeof row.token !== "string" || typeof row.expires !== "number") return null;
    if (!row.ready) {
      // 在同一条写语句中再次验证登录和绑定，阻止先前读取与撤权并发时恢复旧授权。
      const result = db.prepare(`INSERT INTO monitor_previews(session_id,origin,shop,binding_id,binding)
        SELECT s.id,b.origin,b.shop,b.id,? ${criteria}
        ON CONFLICT(session_id,origin,shop) DO UPDATE SET binding_id=excluded.binding_id,binding=excluded.binding`)
        .run(projected, ...params, Date.now(), Date.now());
      if (!result.changes) return null;
    }
    return { ...preview, expiresAt: row.expires, account: {
      sessionId: policy.sessionId, bindingId: source.id, proof: row.token, actions, analyze: policy.analyze,
    } };
  });
}

/** 在输出画面或写入标签前复核终端、授权版本和有效期。 */
function currentPreview(db: DatabaseSync, config: MonitorConfig, scope: MonitorSession): boolean {
  const account = scope.account;
  if (!account) return false;
  return !!db.prepare(`SELECT 1 FROM monitor_previews p
    JOIN account_sessions s ON s.id=p.session_id
    JOIN monitor_bindings b ON b.origin=p.origin AND b.shop=p.shop AND b.id=p.binding_id
    WHERE s.id=? AND s.token=? AND s.expires>? AND s.absolute>? AND b.origin=? AND b.shop=? AND b.id=?`)
    .get(account.sessionId, account.proof, Date.now(), Date.now(), config.origin, scope.shop, account.bindingId);
}

/** 只对账户自动授权请求复核已完成的媒体结果。 */
export function previewValid(config: MonitorConfig, scope: MonitorSession): boolean {
  return withMonitorDb(config, /** 查询与写入前复核共用同一有效性条件。 */ (db): boolean =>
    currentPreview(db, config, scope));
}

/** 一旦本机安装了账号库，禁止通过切换环境参数恢复旧商家配对。 */
function usesAccounts(db: DatabaseSync): boolean {
  return process.env.MERCHANT_ACCESS_DIR !== undefined || process.env.MERCHANT_ORIGIN !== undefined ||
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_sessions'").get();
}

/** 在受控本机签发一次性配对码，限制兑换和会话的绝对期限。 */
export function issueGrant(
  config: MonitorConfig,
  grant: MonitorGrant,
  minutes: number,
): { id: string; code: string } {
  const scope = binding.parse(grant);
  if (scope.operate && (!scope.manage || scope.install)) throw new Error("设备操作需独立的管理授权");
  if (scope.install && (scope.heat || scope.manage || scope.channels.length !== 1)) {
    throw new Error("取景授权仅允许单路预览");
  }
  if (
    new Set(scope.channels).size !== scope.channels.length ||
    !Number.isInteger(minutes) ||
    minutes < 1 ||
    minutes > 480
  ) {
    throw new Error("请检查通道和授权时长");
  }
  const id = randomBytes(5).toString("hex");
  const code = id + "." + randomBytes(16).toString("base64url");
  const now = Date.now();
  withMonitorDb(
    config,
    /** 清理失效凭据，保存可撤销单店授权。 */
    (db) => {
      if (!scope.install && usesAccounts(db)) {
        throw new Error("本地账户模式不支持普通监控配对码");
      }
      db.prepare("DELETE FROM grants WHERE expires<=? OR (token IS NULL AND redeem_by<=?)").run(now, now);
      db.prepare(
        "INSERT INTO grants(id,origin,shop,binding,code,redeem_by,expires) VALUES(?,?,?,?,?,?,?)",
      ).run(
        id,
        config.origin,
        scope.shop,
        JSON.stringify(scope),
        digest(code),
        now + 300_000,
        now + minutes * 60_000,
      );
    },
    true,
  );
  return { id, code };
}

/** 通过本地编号撤销未使用的配对码或已配对会话。 */
export function revokeGrant(config: MonitorConfig, id: string): boolean {
  return withMonitorDb(
    config,
    /** 仅本机调用方可通过非机密编号执行撤销。 */
    (db) => db.prepare("DELETE FROM grants WHERE id=? AND origin=?").run(id, config.origin).changes === 1,
  );
}

/** 一次更新完成检查、失败计数与兑换。并发请求中只有一个可以获得会话。 */
export function redeem(
  config: MonitorConfig,
  shop: string,
  code: string,
  install = false,
): { token: string; expires: number } | null {
  if (!/^[0-9a-f]{10}\.[A-Za-z0-9_-]{22}$/.test(code)) return null;
  const token = randomBytes(32).toString("base64url"),
    now = Date.now(),
    hash = digest(code);
  const row = withMonitorDb(
    config,
    /** 常量格式随机码，最多允许同一编号尝试五次。 */
    (db) =>
      !install && usesAccounts(db) ? null : db
        .prepare(
          `UPDATE grants SET attempts=attempts+1,
        token=CASE WHEN code=? THEN ? ELSE NULL END, code=CASE WHEN code=? THEN NULL ELSE code END
        WHERE id=? AND shop=? AND origin=? AND token IS NULL AND attempts<5 AND redeem_by>? AND expires>?
        AND COALESCE(json_extract(binding,'$.install'),0)=?
        RETURNING expires,token IS NOT NULL AS paired`,
        )
        .get(hash, digest(token), hash, code.slice(0, 10), shop, config.origin, now, now, Number(install)),
  );
  return row?.paired === 1 ? { token, expires: Number(row.expires) } : null;
}

/** 逐次读取会话，作用域必须同时匹配当前门店、可信站点和有效期。 */
export function sessionFor(config: MonitorConfig, token: string, shop: string): MonitorSession | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const row = withMonitorDb(
    config,
    /** 主键查找，拒绝过期及已撤销的令牌。 */
    (db) =>
      db
        .prepare(`SELECT binding,expires FROM grants WHERE token=? AND shop=? AND origin=? AND expires>?
          AND (?=0 OR json_extract(binding,'$.install')=1)`)
        .get(digest(token), shop, config.origin, Date.now(), Number(usesAccounts(db))),
  );
  if (!row || typeof row.binding !== "string") return null;
  const grant = binding.parse(JSON.parse(row.binding));
  return grant.shop === shop ? { ...grant, expiresAt: Number(row.expires) } : null;
}

/** 仅区分成功撤销、浏览器已换店、原令牌已失效，不向页面泄露新店信息。 */
type SessionEnd = "ended" | "changed" | "absent";

/** 主动退出时限定当前商家门店。换店配对成功后仍可注销原店的旧令牌。 */
export function endSession(
  config: MonitorConfig,
  token: string,
  install: boolean,
  expectedShop?: string,
): SessionEnd {
  if (!token) return "absent";
  return withMonitorDb(
    config,
    /** 删除语句本身核对店铺，未命中时只读区分异店有效授权与失效凭据。 */
    (db: DatabaseSync): SessionEnd => {
      const scope = "token=? AND origin=? AND COALESCE(json_extract(binding,'$.install'),0)=?";
      const key = [digest(token), config.origin, Number(install)];
      const shop = expectedShop ?? null;
      const now = Date.now();
      const result = db
        .prepare(`DELETE FROM grants WHERE ${scope} AND (? IS NULL OR (shop=? AND expires>?))`)
        .run(...key, shop, shop, now);
      if (result.changes === 1) return "ended";
      const changed = expectedShop !== undefined && db
        .prepare(`SELECT 1 FROM grants WHERE ${scope} AND shop<>? AND expires>?`)
        .get(...key, expectedShop, now);
      return changed ? "changed" : "absent";
    },
  );
}

/** 按单店与网关读取手动排列；调用方再按获准通道过滤。 */
export function loadLabels(config: MonitorConfig, scope: MonitorSession): unknown {
  const row = withMonitorDb(
    config,
    /** 标签不受摄像头显示名和规则版本变化影响。 */
    (db) =>
      db
        .prepare("SELECT devices FROM labels WHERE shop=? AND edge=? AND gateway=?")
        .get(scope.shop, scope.edgeShop, scope.gateway),
  );
  return typeof row?.devices === "string" ? JSON.parse(row.devices) : [];
}

/** 保存可见通道的显示顺序与分组，不移除该授权未覆盖的其他通道。 */
export function saveLabels(
  config: MonitorConfig,
  token: string,
  scope: MonitorSession,
  devices: { id: string; label: string; group: string }[],
): boolean {
  if (
    !scope.manage ||
    devices.some(
      /** 禁止超出当前绑定编辑。 */
      (device) => !scope.channels.includes(device.id),
    )
  )
    return false;
  return withMonitorDb(
    config,
    /** 在同一事务内检查撤权并保留不可见通道的原始配置。 */
    (db) => {
      db.exec("BEGIN IMMEDIATE");
      if (
        scope.account ? !currentPreview(db, config, scope) : !db
          .prepare("SELECT 1 FROM grants WHERE token=? AND origin=? AND shop=? AND expires>?")
          .get(digest(token), config.origin, scope.shop, Date.now())
      )
        return false;
      const keys = [scope.shop, scope.edgeShop, scope.gateway];
      const previous = db
        .prepare("SELECT devices FROM labels WHERE shop=? AND edge=? AND gateway=?")
        .get(...keys);
      const rest: { id: string }[] =
        typeof previous?.devices === "string" ? JSON.parse(previous.devices) : [];
      const next = [
        ...devices,
        ...rest.filter(
          /** 不把当前不可见的配置返回给编辑者。 */
          (row) => !devices.some((device) => row.id === device.id),
        ),
      ];
      db.prepare("INSERT OR REPLACE INTO labels VALUES (?,?,?,?)").run(...keys, JSON.stringify(next));
      db.exec("COMMIT");
      return true;
    },
  );
}
