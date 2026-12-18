/** 服务端经营登录与终端撤销。只在当前请求内解析凭据，联表核验成员、经营主体和会话期限。 */
import "server-only";
import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { permissions, type AccountIdentity, type AccountProfile, type Permission } from "@/domain/account";
import { coversAllOwnedShops } from "@/server/shops/store";
import { RequestError } from "@/server/request";
import { digest, localConfig, withAccounts } from "./database";

export { localAccounts } from "./database";

/** 一小时的毫秒数，全部期限以服务器时间计算。 */
const hour = 3600_000;
/** 普通会话空闲两小时，信任设备可跨日。绝对到期不随访问延长。 */
function idle(trusted: boolean): number {
  return (trusted ? 7 * 24 : 2) * hour;
}

/** 服务端请求来源与 Cookie 采用同一站点配置，拒绝重复凭据及其他来源的写请求。 */
export function readToken(request: Request | Headers, name?: string): string {
  // Next 的只读 Headers 代理内部也存在 headers 字段，按 Request 独有的方法属性区分。
  const headers = "method" in request ? request.headers : request;
  const { origin, cookie: standard } = localConfig();
  const cookie = name ?? standard;
  const host = headers.get("host") ?? ("url" in request ? new URL(request.url).host : null);
  const unsafe = "method" in request && !["GET", "HEAD", "OPTIONS"].includes(request.method);
  if (host !== new URL(origin).host || (unsafe && headers.get("origin") !== origin) ||
      (headers.has("origin") && headers.get("origin") !== origin) || (unsafe && headers.get("sec-fetch-site") === "cross-site"))
    throw new RequestError(403, "请从工作台受信入口访问。");
  const matches = (headers.get("cookie") ?? "").split(";").map(
    /** 避免分隔符旁空白影响匹配。 */ (part): string => part.trim(),
  ).filter(/** 只接受本站工作台凭据。 */ (part): boolean => part.startsWith(cookie + "="));
  const raw = matches[0]?.slice(cookie.length + 1);
  return matches.length === 1 && raw && /^[\w-]{43}$/.test(raw) ? digest(raw) : "";
}

/** 仅解析受控权限清单。管理员权限由固定角色派生，不使用调用方传来的覆盖项。 */
export function memberPermissions(role: string, encoded: string): Permission[] {
  if (role === "admin") return [...permissions];
  return z.array(z.enum(permissions)).parse(JSON.parse(encoded));
}

/** 从成员的门店授权行构建摄像头权限，空列表不能被扩大为全选。 */
export function scopesFor(db: DatabaseSync, userId: string): AccountIdentity["cameraScopes"] {
  const scopes: AccountIdentity["cameraScopes"] = Object.create(null);
  for (const row of db.prepare(`SELECT s.shop,c.channels FROM account_scopes s
      LEFT JOIN account_camera_limits c ON c.user_id=s.user_id AND c.shop=s.shop WHERE s.user_id=?`).all(userId)) {
    scopes[String(row.shop)] = row.channels === null ? null : z.array(z.string()).parse(JSON.parse(String(row.channels)));
  }
  return scopes;
}

/** 在同一数据库连接上复核会话，敏感操作在写事务内再次调用。 */
export function identityFor(db: DatabaseSync, token: string, renew = false): AccountIdentity {
  const now = Date.now();
  const row = db.prepare(`SELECT u.id,u.username,u.owner,u.role,u.permissions,o.content_owner,
      s.id AS terminal,s.expires,s.absolute,s.seen,s.trusted
    FROM account_sessions s JOIN account_users u ON u.id=s.user_id
    JOIN account_organizations o ON u.owner=o.owner
    WHERE s.token=? AND o.origin=? AND u.enabled=1 AND s.expires>? AND s.absolute>?`).get(token, localConfig().origin, now, now);
  if (!row || (row.role !== "admin" && row.role !== "staff")) throw new RequestError(401, "请先登录工作台。");
  let expiresAt = Number(row.expires);
  if (renew && now - Number(row.seen) >= 60000) {
    expiresAt = Math.min(now + idle(Boolean(row.trusted)), Number(row.absolute));
    const update = db.prepare("UPDATE account_sessions SET seen=?, expires=? WHERE token=? AND expires>? AND seen<=?");
    if (!update.run(now, expiresAt, token, now, now).changes) throw new RequestError(401, "请重新登录工作台。");
  }
  const cameraScopes = scopesFor(db, String(row.id));
  const shopIds = row.role === "admin" ? null : Object.keys(cameraScopes);
  let grants = memberPermissions(row.role, String(row.permissions));
  // 内容按经营主体共享。新增门店后，原先的全店员工须先补齐门店授权。
  if (shopIds && grants.includes("content.manage") && !coversAllOwnedShops(String(row.owner), shopIds))
    grants = grants.filter(/** 撤去跨店能力。 */ (permission): boolean => permission !== "content.manage");
  return {
    userId: String(row.id), username: String(row.username), role: row.role,
    owner: String(row.owner), contentOwner: String(row.content_owner),
    permissions: grants, shopIds, cameraScopes,
    sessionId: String(row.terminal), expiresAt,
  };
}

/** 工作台页面及直接 API 共同入口。无会话不回退到共享经营身份。 */
export function requireAccount(request: Request | Headers): AccountIdentity {
  if (!process.env.MERCHANT_ORIGIN || !process.env.MERCHANT_ACCESS_DIR)
    throw new RequestError(401, "工作台尚未安装。");
  const token = readToken(request);
  if (!token) throw new RequestError(401, "请先登录工作台。");
  return withAccounts(/** 仅业务访问延长空闲时间。 */ (db): AccountIdentity => identityFor(db, token, true));
}

/** 登录、状态查询和管理面板共用对外字段清单。经营归属键和设备映射只留在服务端。 */
export function profileFor(account: AccountIdentity): AccountProfile {
  const { userId, username, role, permissions, shopIds, sessionId, expiresAt } = account;
  return { userId, username, role, permissions, shopIds, sessionId, expiresAt };
}

/** 已验证身份及浏览器凭据，仅在服务端传递至 Set-Cookie。 */
export interface Login {
  account: AccountIdentity;
  raw: string;
  maxAge?: number;
  recoveryCode?: string;
}

/** 认证成功后轮换浏览器凭据。切号时撤掉上个会话，保留同人其他终端。 */
export function issueSession(
  db: DatabaseSync, userId: string, previous: string, agent: string, trusted: boolean,
): Login {
  const now = Date.now();
  const raw = randomBytes(32).toString("base64url");
  const absolute = trusted ? 30 * 24 * hour : 12 * hour;
  const platform = /Android|iPhone|iPad|Windows|Macintosh|Linux/.exec(agent)?.[0] ?? "其他设备";
  const browser = /Edg\//.test(agent) ? "Edge" : /Firefox|Chrome|Safari/.exec(agent)?.[0] ?? "浏览器";
  db.prepare("DELETE FROM account_sessions WHERE expires<=? OR token=?").run(now, previous);
  db.prepare("INSERT INTO account_sessions(id,token,user_id,created,seen,expires,absolute,trusted,device,verified_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(randomUUID(), digest(raw), userId, now, now, now + idle(trusted), now + absolute, Number(trusted), platform + " · " + browser, now);
  const account = identityFor(db, digest(raw));
  audit(db, account.username, "登录工作台", platform + " · " + browser);
  return { account, raw, maxAge: trusted ? absolute / 1000 : undefined };
}

/** 记录有限的操作元数据，禁止写入密码、登录凭据、原始请求与设备地址。 */
export function audit(db: DatabaseSync, actor: string, kind: string, target: string): void {
  db.prepare("INSERT INTO account_audit(at,actor,kind,target) VALUES(?,?,?,?)")
    .run(Date.now(), actor, kind.slice(0, 60), target.slice(0, 180));
  db.exec("DELETE FROM account_audit WHERE id <= (SELECT MAX(id)-10000 FROM account_audit)");
}

/** 供监控等独立服务记录已完成的操作。 */
export function recordAction(identity: AccountIdentity, kind: string, target: string): void {
  withAccounts(/** 仅保存操作名称和站内标识。 */ (db): void => audit(db, identity.username, kind, target));
}
