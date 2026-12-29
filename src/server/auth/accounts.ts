/** 一个正式账号对应一个经营主体。所有设备共享经营数据，登录凭据逐台签发和撤销。 */
import "server-only";
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { getServerRuntimeConfig } from "@/config/runtime";
import { digest, publicUser, resolveMerchantContext, sessionHash, setupMethod } from "../merchant-context";
import { RequestError } from "../request";
import { transaction, withShopDb } from "../shops/database";

const day = 86400000;
const password = z.string().min(10).max(128).refine(value => !!value.trim());
const credentials = z.strictObject({
  username: z.string().trim().regex(/^[a-zA-Z0-9_.-]{3,32}$/),
  password, remember: z.boolean().default(false),
});
const creation = credentials.extend({ displayName: z.string().trim().min(1).max(32), setup: z.literal(true).optional() });
const recovery = credentials.extend({ recoveryCode: z.string().trim().min(1).max(128) });
const change = z.strictObject({ currentPassword: z.string().min(1).max(128), password });
const target = z.strictObject({ id: z.union([z.uuid(), z.literal("others")]) });

function write<T>(run: (db: DatabaseSync) => T) {
  return withShopDb(db => transaction(db, () => run(db)));
}

/** 异步派生密码，避免阻塞监控协商和客流推送。KDF 版本保存在摘要内。 */
async function derive(password: string, salt = randomBytes(16).toString("hex")) {
  const hash = await new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
  return ["scrypt-v1", salt, hash.toString("hex")].join("$");
}

async function verify(password: string, stored: string) {
  const candidate = Buffer.from(await derive(password, stored.split("$")[1]));
  return stored.length === candidate.length && timingSafeEqual(Buffer.from(stored), candidate);
}

/** 限制单个账号的连续失败和整个入口的计算量。耗时的密码运算放在事务之外。 */
function reserveAttempt(action: string, username: string) {
  const now = Date.now();
  const key = digest(action + "/" + username.toLowerCase());
  const initializing = write(db => {
    db.prepare("DELETE FROM auth_attempts WHERE expires_at<=?").run(now);
    const upsert = db.prepare(`INSERT INTO auth_attempts VALUES(?,1,?)
      ON CONFLICT(key) DO UPDATE SET attempts=attempts+1 RETURNING attempts`);
    if (Number(upsert.get(key, now + 300000)?.attempts) > 8 ||
        Number(upsert.get("total", now + 60000)?.attempts) > 60) {
      throw new RequestError(429, "操作过于频繁，请稍后重试。");
    }
    // 兼容未传 setup 的旧客户端，防止并发首登在密码计算期间转为普通注册。
    return action === "register" && !db.prepare("SELECT 1 FROM users LIMIT 1").get();
  });
  return { key, initializing };
}

function deviceName(headers: Headers) {
  const agent = headers.get("user-agent") ?? "";
  const platform = /iPhone/.test(agent) ? "iPhone" : /iPad/.test(agent) ? "iPad" :
    /Android/.test(agent) ? "Android" : /Windows/.test(agent) ? "Windows" :
    /Macintosh/.test(agent) ? "Mac" : /Linux/.test(agent) ? "Linux" : "其他设备";
  const browser = /Edg/.test(agent) ? "Edge" : /Firefox|FxiOS/.test(agent) ? "Firefox" :
    /Chrome|CriOS/.test(agent) ? "Chrome" : /Safari/.test(agent) ? "Safari" : "浏览器";
  return platform + " · " + browser;
}

function removeCurrent(db: DatabaseSync, headers: Headers) {
  const hash = sessionHash(headers);
  const row = hash && db.prepare("DELETE FROM user_sessions WHERE token_hash=? RETURNING id").get(hash);
  return row ? [String(row.id)] : [];
}

export function logout(headers: Headers) {
  return write(db => removeCurrent(db, headers));
}

interface Account {
  userId: string;
  username: string;
  displayName: string;
}

function issue(db: DatabaseSync, headers: Headers, account: Account, expiresAt: number, key: string,
               recoveryCode?: string, revoked: string[] = []) {
  const now = Date.now();
  const token = randomBytes(32).toString("hex");
  revoked.push(...removeCurrent(db, headers));
  db.prepare("DELETE FROM user_sessions WHERE expires_at<=?").run(now);
  db.prepare("DELETE FROM auth_attempts WHERE key=?").run(key);
  db.prepare(`INSERT INTO user_sessions(id,user_id,token_hash,device_name,created_at,last_active_at,expires_at)
    VALUES (?,?,?,?,?,?,?)`).run(randomUUID(), account.userId, digest(token), deviceName(headers), now, now, expiresAt);
  return { token, expiresAt, revoked, body: { user: publicUser(account), recoveryCode } };
}

function findUser(username: string) {
  return withShopDb(db => db.prepare(`SELECT id AS userId,username,display_name AS displayName,
    password_hash AS passwordHash,recovery_hash AS recoveryHash FROM users WHERE username=?`).get(username)) as
    (Account & { passwordHash: string; recoveryHash: string }) | undefined;
}

function newRecoveryCode() {
  return randomBytes(16).toString("hex").match(/.{4}/g)!.join("-").toUpperCase();
}

/** 查询、绑定历史范围、建号在同一事务完成。客户端不能指定 owner 或认领其他账号的门店。 */
export async function register(headers: Headers, data: unknown) {
  const { username, password, displayName, remember, setup } = creation.parse(data);
  const { key, initializing } = reserveAttempt("register", username);
  const hash = await derive(password);
  const code = newRecoveryCode();
  return write(db => {
    const first = !db.prepare("SELECT 1 FROM users LIMIT 1").get();
    if (!first && (setup || initializing)) throw new RequestError(409, "工作台已完成初始化，请刷新后登录。");
    const method = first ? setupMethod(db, headers, true) : null;
    if (first && !method) throw new RequestError(403, "当前设备无法初始化工作台，请在部署设备上完成首次设置。");
    if (db.prepare("SELECT 1 FROM users WHERE username=?").get(username)) {
      throw new RequestError(409, "该账号已注册，请直接登录或更换账号。");
    }
    const userId = randomUUID();
    const legacy = getServerRuntimeConfig().identity;
    const owner = method === "local" ? legacy.demoMerchantOwner || "demo-merchant" : userId;
    const contentOwner = method === "local" ? legacy.demoContentOwner || owner : userId;
    db.prepare(`INSERT INTO users(id,username,display_name,owner_key,content_owner,password_hash,recovery_hash,created_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(userId, username, displayName, owner, contentOwner, hash, digest(code), Date.now());
    return issue(db, headers, { userId, username, displayName }, Date.now() + (remember ? 30 : 1) * day, key, code);
  });
}

export async function login(headers: Headers, data: unknown) {
  const { username, password, remember } = credentials.parse(data);
  const { key } = reserveAttempt("login", username);
  const user = findUser(username);
  if (!await verify(password, user?.passwordHash ?? "") || !user) {
    throw new RequestError(401, "账号或密码不正确。");
  }
  return write(db => {
    // 如果密码验证期间发生密码重置，旧凭据不能重新签发会话。
    if (!db.prepare("SELECT 1 FROM users WHERE id=? AND password_hash=?").get(user.userId, user.passwordHash)) {
      throw new RequestError(401, "密码已变更，请重新登录。");
    }
    return issue(db, headers, user, Date.now() + (remember ? 30 : 1) * day, key);
  });
}

/** 改密和找回均轮换恢复码与会话。已登录设备须先核对当前密码。 */
export async function replacePassword(headers: Headers, data: unknown, recover: boolean) {
  const context = recover ? null : resolveMerchantContext(headers);
  const input = context ? { ...change.parse(data), username: context.username } : recovery.parse(data);
  const { key } = reserveAttempt(recover ? "recover" : "password", input.username);
  const user = findUser(input.username);
  if ("currentPassword" in input) {
    if (input.currentPassword === input.password) throw new RequestError(422, "请设置与当前密码不同的新密码。");
    if (!await verify(input.currentPassword, user?.passwordHash ?? "") || !user) {
      throw new RequestError(403, "当前密码不正确。");
    }
  } else if (!user || digest(input.recoveryCode.toUpperCase()) !== user.recoveryHash) {
    throw new RequestError(403, "账号或恢复码不正确。");
  }
  const nextHash = await derive(input.password);
  const code = newRecoveryCode();
  return write(db => {
    if (context && !db.prepare("SELECT 1 FROM user_sessions WHERE id=? AND expires_at>?").get(context.sessionId, Date.now())) {
      throw new RequestError(401, "登录已失效，请重新登录。");
    }
    const updated = db.prepare(`UPDATE users SET password_hash=?, recovery_hash=?
      WHERE id=? AND password_hash=? AND recovery_hash=?`).run(nextHash, digest(code), user.userId, user.passwordHash, user.recoveryHash);
    if (!updated.changes) throw new RequestError(409, "凭据已变更，请重试。");
    const revoked = db.prepare("DELETE FROM user_sessions WHERE user_id=? RETURNING id").all(user.userId);
    const expires = context?.expiresAt ?? Date.now() + ("remember" in input && input.remember ? 30 : 1) * day;
    db.prepare("DELETE FROM auth_attempts WHERE key=?").run(digest("login/" + user.username.toLowerCase()));
    return issue(db, headers, user, expires, key, code, revoked.map(row => String(row.id)));
  });
}

export function listDevices(headers: Headers) {
  const context = resolveMerchantContext(headers);
  const rows = withShopDb(db => db.prepare(`SELECT id, device_name AS name, created_at AS createdAt,
    last_active_at AS lastActiveAt, expires_at AS expiresAt FROM user_sessions
    WHERE user_id=? AND expires_at>? ORDER BY id=? DESC, last_active_at DESC`)
    .all(context.userId, Date.now(), context.sessionId));
  return { user: publicUser(context), devices: rows.map(row => ({ ...row, current: row.id === context.sessionId })) };
}

export function revokeDevices(headers: Headers, data: unknown) {
  const { userId, sessionId } = resolveMerchantContext(headers);
  const { id } = target.parse(data);
  if (id === sessionId) throw new RequestError(422, "请使用退出登录退出当前设备。");
  return write(db => db.prepare(`DELETE FROM user_sessions WHERE user_id=? AND id<>? AND (?='others' OR id=?) RETURNING id`)
    .all(userId, sessionId, id, id).map(row => String(row.id)));
}
