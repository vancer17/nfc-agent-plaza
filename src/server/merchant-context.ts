/** 经营端只接受持有有效会话的正式账号。匿名素材、会员与顾客访问会话独立解析。 */
import "server-only";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { allowLanSetup } from "./auth/setup";
import { RequestError } from "./request";
import { withShopDb } from "./shops/database";

export const SESSION_COOKIE = "plaza_session";

export interface MerchantContext {
  mode: "user";
  userId: string;
  username: string;
  displayName: string;
  owner: string;
  contentOwner: string;
  sessionId: string;
  expiresAt: number;
}

export function digest(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function sessionHash(headers: Headers) {
  const token = headers.get("cookie")?.match(/(?:^|;\s*)plaza_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  return token && digest(token);
}

/** 仅回环直连可认领历史数据。核对原始主机和地址，禁止代理代为认领。 */
export function localSetup(headers: Headers) {
  if (headers.get("x-plaza-local-peer") !== "1") return false;
  const host = headers.get("host") ?? "";
  const forwarded = headers.get("x-forwarded-host");
  const addresses = [headers.get("x-forwarded-for"), headers.get("x-real-ip")].filter(Boolean);
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)
    && (!forwarded || forwarded === host) && !headers.has("forwarded")
    && addresses.every(value => value!.split(",").every(ip =>
      ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip.trim())));
}

/** 登录页和写事务共用开户范围，局域网账号不继承原门店或内容库。 */
export function setupMethod(db: DatabaseSync, headers: Headers, writing: boolean): "local" | "lan" | null {
  if (localSetup(headers)) return "local";
  return allowLanSetup(db, headers, writing) ? "lan" : null;
}

/** 仅显式公开的三个字段可以用于顶栏、浏览器和账号 API。 */
export function publicUser(user: Pick<MerchantContext, "userId" | "username" | "displayName">) {
  return { id: user.userId, username: user.username, displayName: user.displayName };
}

function readContext(db: DatabaseSync, hash: string, now = Date.now()) {
  const row = db.prepare(`SELECT s.id AS sessionId,s.expires_at AS expiresAt,s.last_active_at AS lastActive,
    u.id AS userId,u.username,u.display_name AS displayName,u.owner_key AS owner,u.content_owner AS contentOwner
    FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?`).get(hash, now);
  if (!row) return null;
  // 监控 SSE 高频复查同一个会话，活跃时间最多每分钟落盘一次。
  if (Number(row.lastActive) < now - 60000) {
    db.prepare("UPDATE user_sessions SET last_active_at=? WHERE id=?").run(now, row.sessionId);
  }
  return {
    mode: "user" as const, userId: String(row.userId), username: String(row.username), displayName: String(row.displayName),
    owner: String(row.owner), contentOwner: String(row.contentOwner),
    sessionId: String(row.sessionId), expiresAt: Number(row.expiresAt),
  };
}

export function getSessionInfo(headers: Headers) {
  return withShopDb(db => {
    const hash = sessionHash(headers);
    const context = hash && readContext(db, hash);
    const setup = !context && !db.prepare("SELECT 1 FROM users LIMIT 1").get();
    const method = setup ? setupMethod(db, headers, false) : null;
    return { user: context ? publicUser(context) : null, setup, canSetup: !!method, lanSetup: method === "lan" };
  });
}

export function resolveMerchantContext(request: Request | Headers): MerchantContext {
  const hash = sessionHash("get" in request ? request : request.headers);
  const context = hash && withShopDb(db => readContext(db, hash));
  if (!context) throw new RequestError(401, "请先登录工作台。");
  return context;
}

/** 网关回收媒体连接时只持有会话编号，不能用编号本身登录。 */
export function isMerchantSessionActive(sessionId: string): boolean {
  return withShopDb(db => !!db.prepare("SELECT 1 FROM user_sessions WHERE id=? AND expires_at>?").get(sessionId, Date.now()));
}
