/**
 * 现场标定任务的本机签发、续接和撤销。只由本机安装工具调用，不通过工作台开放签发。
 * 使用与正式账号、机位映射相同的 SQLite 事务，经营库只读，任务中不保存影像或设备凭据。
 */
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

/** 仅包含预设的本机操作提示，底层数据库或路径错误不得原样输出。 */
export class CalibrationGrantError extends Error {}

/** 签发参数只允许本机已经登记的门店、通道和账号，不接收设备地址或发布程序路径。 */
export interface CalibrationGrant {
  shop: string;
  channel: string;
  user?: string;
  founder: boolean;
  publish: boolean;
  publisher?: string;
  minutes: number;
  maintenance: boolean;
  resume?: string;
}

/** 仅首次签发时初始化任务表。Web 请求没有建表、签发或延长授权的能力。 */
function install(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS calibration_tasks (
      -- 独立于安装配对的授权范围，重新绑定后原任务因 binding_id 不匹配而失效。
      id TEXT PRIMARY KEY, origin TEXT NOT NULL, owner TEXT NOT NULL, shop TEXT NOT NULL,
      binding_id TEXT NOT NULL, channel TEXT NOT NULL, user_id TEXT NOT NULL, publisher_id TEXT,
      maintenance INTEGER NOT NULL CHECK(maintenance IN (0,1)),
      issued INTEGER NOT NULL, expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)),
      -- 草稿版本和计划版本分开。只有通过全计划预检的提交才写入确认摘要。
      version INTEGER NOT NULL DEFAULT 0, base TEXT, geometry TEXT, names TEXT, updated INTEGER NOT NULL,
      submitted INTEGER NOT NULL DEFAULT 0 CHECK(submitted IN (0,1)), digest TEXT,
      -- 发布前先占用幂等键。边缘进程确认进入终态后才允许保存下一版。
      job TEXT UNIQUE, job_at INTEGER, job_seen INTEGER NOT NULL DEFAULT 0 CHECK(job_seen IN (0,1)),
      finished INTEGER NOT NULL DEFAULT 0 CHECK(finished IN (0,1))
    );
    CREATE INDEX IF NOT EXISTS calibration_edit ON calibration_tasks(origin,shop,user_id,expires);
    CREATE INDEX IF NOT EXISTS calibration_publish ON calibration_tasks(origin,shop,publisher_id,expires);
  `);
}

/** 本机终端不借用浏览器身份。审计只记录任务定位范围，绝不包含配对凭据与原始画面。 */
function logGrant(db: DatabaseSync, kind: string, target: string): void {
  db.prepare("INSERT INTO account_audit(at, actor, kind, target) VALUES(?,?,?,?)").run(Date.now(), "本机终端", kind, target);
  db.exec("DELETE FROM account_audit WHERE id <= (SELECT MAX(id)-10000 FROM account_audit)");
}

const memberFields = z.object({
  id: z.string(), owner: z.string(), role: z.enum(["admin", "staff"]), permissions: z.string(),
});

/** 按账号 ID 或规范化登录名唯一定位。初始管理员须显式选择，不能用未命中账号代替。 */
function member(db: DatabaseSync, origin: string, name: string | undefined, founder: boolean): z.infer<typeof memberFields> {
  if (founder === (name !== undefined)) throw new CalibrationGrantError("请选择一名使用者");
  const rows = db.prepare(`SELECT u.id,u.owner,u.role,u.permissions
    FROM account_users u JOIN account_organizations o ON o.owner=u.owner
    WHERE o.origin=? AND u.enabled=1 AND
      (CASE WHEN ?=1 THEN u.id=o.founder ELSE u.id=? OR u.login=? END) LIMIT 2`)
    .all(origin, Number(founder), name ?? "", name?.trim().normalize("NFKC").toLowerCase() ?? "");
  if (rows.length !== 1) throw new CalibrationGrantError("没有唯一的有效成员");
  return memberFields.parse(rows[0]);
}

/** 以只读方式核对实际经营归属。签发工具不能通过错误的路径创建新的门店库。 */
function ownerMatches(database: string, shop: string, owner: string): boolean {
  const stores = new DatabaseSync(database, { readOnly: true, timeout: 500 });
  try {
    return !!stores.prepare("SELECT 1 FROM shops WHERE id=? AND owner=?").get(shop, owner);
  } finally {
    stores.close();
  }
}

/** 检查正式账号和已有绑定的交集。维护和固定标定都需要实时监控权限。 */
function authorizedBinding(
  db: DatabaseSync, origin: string, scope: CalibrationGrant, actor: ReturnType<typeof member>,
): string {
  const { shop, channel } = scope;
  const row = db.prepare(`SELECT b.id FROM monitor_bindings b WHERE b.origin=? AND b.shop=?
    AND json_extract(b.binding,'$.shop')=b.shop AND json_extract(b.binding,'$.install')=0
    AND EXISTS(SELECT 1 FROM json_each(b.binding,'$.channels') WHERE value=?)`).get(origin, shop, channel);
  if (!row || typeof row.id !== "string") throw new CalibrationGrantError("指定的门店和通道尚未绑定");
  if (actor.role !== "admin") {
    const visible = db.prepare(`SELECT 1 FROM account_scopes s LEFT JOIN account_camera_limits c
      ON c.user_id=s.user_id AND c.shop=s.shop WHERE s.user_id=? AND s.shop=? AND
      (c.channels IS NULL OR EXISTS(SELECT 1 FROM json_each(c.channels) WHERE value=?))`).get(actor.id, shop, channel);
    if (!visible || !z.array(z.string()).parse(JSON.parse(actor.permissions)).includes("monitor.view"))
      throw new CalibrationGrantError("机位超出成员权限");
  }
  return row.id;
}

/** 事务内签发短时单机位任务。续接仅复制同一人、同一绑定、同一用途的几何，不沿用审批。 */
export function issueCalibration(
  db: DatabaseSync, origin: string, shops: string, scope: CalibrationGrant,
): string {
  if (!/^[A-Za-z0-9_-]{1,90}$/.test(scope.shop) || !/^[a-z][a-z0-9_-]{0,47}$/.test(scope.channel)
      || !Number.isInteger(scope.minutes) || scope.minutes < 1 || scope.minutes > 480
      || (scope.publish && scope.publisher !== undefined)) throw new CalibrationGrantError("任务参数错误");
  install(db);
  const editor = member(db, origin, scope.user, scope.founder);
  if (!ownerMatches(shops, scope.shop, editor.owner)) throw new CalibrationGrantError("门店归属不符");
  const publisher = scope.publisher !== undefined ? member(db, origin, scope.publisher, false) : scope.publish ? editor : null;
  if (publisher && (publisher.owner !== editor.owner || publisher.role !== "admin")) throw new CalibrationGrantError("发布者须为本店管理员");
  const binding = authorizedBinding(db, origin, scope, editor);
  const id = randomBytes(16).toString("hex");
  const now = Date.now();
  const range = [origin, editor.owner, scope.shop, binding, scope.channel, editor.id, Number(scope.maintenance)];
  const previous = scope.resume === undefined ? null : db.prepare(`SELECT base,geometry,names FROM calibration_tasks
    WHERE id=? AND origin=? AND owner=? AND shop=? AND binding_id=? AND channel=? AND user_id=? AND maintenance=?
      AND version>0 AND (job IS NULL OR finished=1)`).get(scope.resume, ...range);
  if (scope.resume !== undefined && !previous) throw new CalibrationGrantError("旧草稿不在该任务范围或正在发布");
  db.prepare(`INSERT INTO calibration_tasks(id,origin,owner,shop,binding_id,channel,user_id,maintenance,
    publisher_id,issued,expires,updated,version,base,geometry,names) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, ...range, publisher?.id ?? null, now, now + scope.minutes * 60000, now, previous ? 1 : 0,
      previous?.base ?? null, previous?.geometry ?? null, previous?.names ?? null);
  logGrant(db, publisher ? "签发标定与发布任务" : "签发标定任务", scope.shop + "/" + scope.channel + "/" + id);
  return id;
}

/** 撤销后所有登录终端立即失去该任务，本机维护状态和既有标定不随撤销改变。 */
export function revokeCalibration(db: DatabaseSync, origin: string, id: string): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='calibration_tasks'").get()) return false;
  const changed = db.prepare("UPDATE calibration_tasks SET revoked=1 WHERE id=? AND origin=? AND revoked=0")
    .run(id, origin).changes === 1;
  if (changed) logGrant(db, "撤销标定任务", id);
  return changed;
}
