/** 经营账户管理。权限按组织、功能、门店和本机已登记通道依次收窄。 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { hashPassword } from "@better-auth/utils/password";
import { z } from "zod";
import { permissions, type AccountDashboard, type AccountIdentity, type AccountTerminal, type AccountUser, type AuditEntry } from "@/domain/account";
import { listOwnedShops } from "@/server/shops/store";
import { RequestError } from "@/server/request";
import { confirmPassword, loginKey, password, username } from "./credentials";
import { atomic, withAccounts } from "./database";
import { audit, identityFor, memberPermissions, profileFor, scopesFor } from "./session";

const id = z.string().uuid();
const shop = z.string().regex(/^[A-Za-z0-9_-]{1,90}$/);
const currentPassword = z.string().min(1).max(128).optional();
const remove = z.object({ id, currentPassword }).strict();
const member = z.object({
  id: id.optional(), currentPassword, username, password: password.optional(),
  role: z.enum(["admin", "staff"]), enabled: z.boolean(), permissions: z.enum(permissions).array().max(permissions.length),
  shopIds: shop.array().max(256),
}).strict();

/** 仅列出经营主体可分配的门店，授权表单不依赖设备目录。 */
function shopsFor(owner: string): AccountDashboard["shops"] {
  return listOwnedShops(owner).map(/** 不暴露门店草稿及摄像头密钥。 */ ({ merchant }) => ({
    id: merchant.id, name: merchant.name,
  }));
}

/** 仅返回公开成员字段。管理员自动拥有全部经营范围。 */
function usersFor(db: DatabaseSync, owner: string): AccountUser[] {
  const rows = db.prepare("SELECT u.id,u.username,u.enabled,u.role,u.permissions,o.founder FROM account_users u JOIN account_organizations o ON u.owner=o.owner WHERE u.owner=? ORDER BY u.rowid").all(owner);
  return rows.map(/** 在同一个读快照内解析各用户资源范围。 */ (row): AccountUser => {
    const cameraScopes = scopesFor(db, String(row.id));
    return {
      id: String(row.id), username: String(row.username), enabled: Boolean(row.enabled), founder: row.id === row.founder,
      role: row.role === "admin" ? "admin" : "staff", permissions: memberPermissions(String(row.role), String(row.permissions)),
      shopIds: Object.keys(cameraScopes), limitedCameras: Object.values(cameraScopes).some(
        /** 仅提示旧授权存在独立限制。 */ (limit): boolean => limit !== null),
    };
  });
}

/** 普通用户仅能管理本人终端。管理员可核查本经营主体最近登录及操作事件。 */
export function dashboard(token: string): AccountDashboard {
  return withAccounts(/** 管理页读取与当前授权共享快照。 */ (db): AccountDashboard => {
    db.exec("BEGIN");
    const account = identityFor(db, token);
    const admin = account.role === "admin";
    const sessions = db.prepare(`SELECT s.id,s.user_id,u.username,s.device,s.created,s.seen,s.expires,s.trusted
      FROM account_sessions s JOIN account_users u ON s.user_id=u.id
      WHERE u.owner=? AND s.expires>? AND (?=1 OR u.id=?) ORDER BY s.seen DESC LIMIT 500`)
      .all(account.owner, Date.now(), Number(admin), account.userId).map(
        /** 终端编号与认证令牌相互独立。 */ (r): AccountTerminal => ({
          id: String(r.id), userId: String(r.user_id), username: String(r.username), device: String(r.device),
          createdAt: Number(r.created), lastSeen: Number(r.seen), expiresAt: Number(r.expires), trusted: Boolean(r.trusted),
        }),
      );
    const events = admin ? db.prepare("SELECT id,at,actor,kind,target FROM account_audit ORDER BY id DESC LIMIT 200").all()
      .map(/** 本地实例只接管一个经营主体。 */ (r): AuditEntry => ({
        id: Number(r.id), at: Number(r.at), actor: String(r.actor), kind: String(r.kind), target: String(r.target),
      })) : [];
    const users = admin ? usersFor(db, account.owner) : [];
    db.exec("COMMIT");
    return { account: profileFor(account), users, sessions, audit: events, shops: admin ? shopsFor(account.owner) : [] };
  });
}

/** 校验店员可被授予的功能和门店。设备准入由网关动态决定。 */
function validateScope(data: z.infer<typeof member>, owner: string): void {
  if (data.role === "admin") {
    if (data.shopIds.length || data.permissions.length) throw new RequestError(400, "管理员不能另设门店或功能范围。");
    return;
  }
  const allowed = new Set(shopsFor(owner).map(/** 以经营库为准。 */ (s): string => s.id));
  const ids = new Set(data.shopIds);
  const grants = new Set(data.permissions);
  if (!ids.size || !grants.size || ids.size !== data.shopIds.length ||
      data.shopIds.some(/** 禁止越店授权。 */ (s): boolean => !allowed.has(s)) ||
      data.permissions.some(/** 管理权限只能通过管理员角色授予。 */ (p): boolean => p.startsWith("system.")))
    throw new RequestError(400, "请为店员选择有效的门店及业务权限。");
  if (grants.has("store.manage") && !grants.has("store.view"))
    throw new RequestError(400, "管理门店同时需要查看门店权限。");
  if (grants.has("content.manage") && ids.size !== allowed.size)
    throw new RequestError(400, "内容库为商家共享，需具备全部门店的访问范围。");
  if (!grants.has("monitor.view") && data.permissions.some(
    /** 不向无预览权限的成员附加设备能力。 */ (p): boolean => p.startsWith("monitor.")))
    throw new RequestError(400, "监控操作需先选择查看实时监控。");
}

/** 获取本次操作的管理员身份，店员不能通过重认证提升权限。 */
function administrator(db: DatabaseSync, token: string): AccountIdentity {
  const actor = identityFor(db, token);
  if (actor.role !== "admin") throw new RequestError(403, "需要管理员权限。");
  return actor;
}

/** 取出持久化权限用于比对，首位管理员与当前操作者受保护。 */
function targetOf(db: DatabaseSync, actor: AccountIdentity, target: string): AccountUser {
  const row = db.prepare(`SELECT u.username,u.enabled,u.role,u.permissions,o.founder FROM account_users u
    JOIN account_organizations o ON u.owner=o.owner WHERE u.owner=? AND u.id=?`).get(actor.owner, target);
  if (!row) throw new RequestError(404, "找不到该用户。");
  if (target === actor.userId || row.founder === target) throw new RequestError(403, "不能直接编辑本人或初始管理员。");
  return {
    id: target, username: String(row.username), enabled: Boolean(row.enabled),
    role: row.role === "admin" ? "admin" : "staff", permissions: memberPermissions(String(row.role), String(row.permissions)),
    shopIds: Object.keys(scopesFor(db, target)),
  };
}

/** 新增高影响操作能力时每次验证；普通授权变更可复用本次登录最近五分钟的密码验证。 */
function checkChange(db: DatabaseSync, actor: AccountIdentity, data: z.infer<typeof member>): void {
  const old = data.id ? targetOf(db, actor, data.id) : undefined;
  if (data.currentPassword) return; // 调用方已验证，写事务内还会复核同一会话和目标。
  const activated = !old || (!old.enabled && data.enabled);
  const wider = activated || data.shopIds.some(/** 扩展到新门店也会授予已有的设备权限。 */
    (shopId): boolean => !old?.shopIds.includes(shopId));
  const changesRole = old && old.role !== data.role;
  const deviceGrant = data.permissions.some(/** 重启设备、移除设备与启停分析均可影响整店。 */
    (permission): boolean => ["monitor.device.operate", "monitor.device.remove", "monitor.analysis.manage"].includes(permission)
      && (wider || !old?.permissions.includes(permission)));
  if (changesRole || (old && data.password) || deviceGrant ||
      (data.role === "admin" && (!old || data.enabled || data.username !== old.username)))
    throw new RequestError(428, "此操作需要验证当前管理员密码。");
  if (!wider && !data.permissions.some(/** 单纯缩减范围和紧急停用可立即生效。 */
    (p): boolean => !old?.permissions.includes(p))) return;
  const now = Date.now();
  const recent = db.prepare("SELECT 1 FROM account_sessions WHERE id=? AND verified_at>? AND verified_at<=?")
    .get(actor.sessionId, now - 300_000, now);
  if (!recent) throw new RequestError(428, "请验证当前管理员密码后继续。");
}

/** 只允许已完成密码核验且成功提交的同一终端更新验证时间。 */
function markVerified(db: DatabaseSync, actor: AccountIdentity): void {
  db.prepare("UPDATE account_sessions SET verified_at=? WHERE id=?").run(Date.now(), actor.sessionId);
  audit(db, actor.username, "管理员身份复核", actor.username);
}

/** 创建与修改共用校验。成员变更时原设备和监控会话在同一事务中撤销。 */
export async function saveMember(token: string, input: unknown): Promise<void> {
  const data = member.parse(input);
  if (!data.id && !data.password) throw new RequestError(400, "新用户需要设置密码。");
  if (data.currentPassword) await confirmPassword(token, data.currentPassword, true);
  withAccounts(/** 慢哈希前先校验权限及验证时效。 */ (db): void => {
    const actor = administrator(db, token);
    validateScope(data, actor.owner);
    checkChange(db, actor, data);
  });
  const encoded = data.password ? await hashPassword(data.password) : null;
  withAccounts(/** 授权与角色只有一种写入方式。 */ (db): void => atomic(db, /** 复核当前会话并提交授权。 */ (): void => {
    const admin = administrator(db, token);
    validateScope(data, admin.owner);
    checkChange(db, admin, data);
    const key = data.id ?? randomUUID();
    const login = loginKey(data.username);
    const desired = JSON.stringify(data.role === "admin" ? [] : Array.from(new Set(data.permissions)));
    if (db.prepare("SELECT 1 FROM account_users WHERE login=? AND id<>?").get(login, key))
      throw new RequestError(409, "该用户名已存在。");
    if (data.id) {
      db.prepare(`UPDATE account_users SET username=?,login=?,password=COALESCE(?,password),role=?,enabled=?,
        permissions=?,revision=revision+1 WHERE id=?`).run(data.username, login, encoded, data.role, Number(data.enabled), desired, key);
      db.prepare("DELETE FROM account_scopes WHERE user_id=?").run(key);
      db.prepare("DELETE FROM account_sessions WHERE user_id=?").run(key);
    } else {
      db.prepare(`INSERT INTO account_users(id,owner,username,login,password,role,enabled,permissions)
        VALUES(?,?,?,?,?,?,?,?)`).run(key, admin.owner, data.username, login, encoded, data.role, Number(data.enabled), desired);
    }
    if (data.role === "staff") {
      const insert = db.prepare("INSERT INTO account_scopes(user_id,shop) VALUES(?,?)");
      for (const store of data.shopIds) insert.run(key, store);
    }
    if (data.currentPassword) markVerified(db, admin);
    audit(db, admin.username, !data.id ? "创建用户" : data.enabled ? "修改用户与权限" : "停用用户", data.username);
  }));
}

/** 删除用户同时由外键回收终端及门店授权，不删除门店资料。 */
export async function deleteMember(token: string, input: unknown): Promise<void> {
  const data = remove.parse(input);
  if (!data.currentPassword) {
    withAccounts(/** 拒绝未登录及非管理员的删除请求。 */ (db): void => {
      targetOf(db, administrator(db, token), data.id);
    });
    throw new RequestError(428, "删除用户需要验证当前管理员密码。");
  }
  await confirmPassword(token, data.currentPassword, true);
  withAccounts(/** 保留经营主体和历史业务记录。 */ (db): void => atomic(db, /** 在权限复核后删除。 */ (): void => {
    const admin = administrator(db, token);
    const target = targetOf(db, admin, data.id);
    markVerified(db, admin);
    db.prepare("DELETE FROM account_users WHERE id=?").run(data.id);
    audit(db, admin.username, "删除用户", target.username);
  }));
}

/** 门店权限撤销与本人退出均直接删除数据库会话，边缘控制连接通过同库复查停止。 */
export function revokeTerminal(token: string, input: unknown, logout: boolean): void {
  const target = logout ? undefined : z.object({ id }).strict().parse(input).id;
  withAccounts(/** 仅允许本人或管理员终止同组织会话。 */ (db): void => atomic(db, /** 退出和审计同时生效。 */ (): void => {
    if (logout && !db.prepare("SELECT 1 FROM account_sessions WHERE token=? AND expires>?").get(token, Date.now())) return;
    const actor = identityFor(db, token);
    const row = db.prepare(`SELECT u.id,u.username,s.device FROM account_sessions s JOIN account_users u ON u.id=s.user_id
      WHERE s.id=? AND u.owner=?`).get(target ?? actor.sessionId, actor.owner);
    if (!row || (row.id !== actor.userId && actor.role !== "admin")) throw new RequestError(404, "找不到该终端。");
    db.prepare("DELETE FROM account_sessions WHERE id=?").run(target ?? actor.sessionId);
    audit(db, actor.username, logout ? "退出登录" : "终止登录", String(row.username) + " · " + String(row.device));
  }));
}
