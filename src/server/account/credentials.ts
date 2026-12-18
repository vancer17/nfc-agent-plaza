/** 本地账户口令与离线恢复。Better Auth 的异步 scrypt 在 SQLite 写事务之外执行。 */
import "server-only";
import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { hashPassword, verifyPassword } from "@better-auth/utils/password";
import { z } from "zod";
import type { AccountIdentity } from "@/domain/account";
import { RequestError } from "@/server/request";
import { setupCode, setupReady } from "./bootstrap";
import { atomic, digest, localConfig, withAccounts } from "./database";
import { legacyContentOwner, legacyOwner } from "./legacy";
import { audit, identityFor, issueSession, type Login } from "./session";

/** 登录名限定在单行可显示字符内，兼容汉字。 */
export const username = z.string().trim().normalize("NFKC").min(3).max(40).regex(/^[\p{L}\p{N}_.-]+$/u);
/** 密码不裁掉有效的首尾字符，拒绝空白口令。 */
export const password = z.string().max(128).normalize("NFKC").min(12).max(128).regex(/\S/);
const initial = z.object({ username, password, code: setupCode }).strict();
const registration = initial.partial({ code: true });
const login = z.object({ username, password: z.string().min(1).max(128), trusted: z.boolean().default(false) }).strict();

/** 防止通过不同大小写绕过账号唯一性和失败计数。 */
export function loginKey(name: string): string {
  return name.normalize("NFKC").toLowerCase();
}

/** 预约一次慢校验。单账号五分钟内至多八次失败，全站限制随机名称消耗的计算资源。 */
function reserve(key: string): number {
  const now = Date.now();
  withAccounts(/** 跨进程共享尝试次数。 */ (db): void => atomic(db, /** 先预约再计算，避免并发绕过。 */ (): void => {
    db.prepare("DELETE FROM account_attempts WHERE until<=?").run(now);
    for (const [scope, limit] of [["all", 120], [digest(key), 8]] as const) {
      const row = db.prepare(`INSERT INTO account_attempts VALUES(?,?,1)
        ON CONFLICT(key) DO UPDATE SET attempts=attempts+1 WHERE attempts<? RETURNING attempts`)
        .get(scope, now + 300000, limit);
      if (!row) throw new RequestError(429, "尝试次数过多，请稍后再试。");
    }
  }));
  return now;
}

/** 成功后清除相应失败计数，不影响其他账户。 */
function verified(db: DatabaseSync, key: string, started: number): void {
  db.prepare("DELETE FROM account_attempts WHERE key=? AND until<=?").run(digest(key), started + 300000);
  db.prepare("UPDATE account_attempts SET attempts=attempts-1 WHERE key='all' AND attempts>0 AND until<=?").run(started + 300000);
}

/** 初始安装必须有本机引导授权，离线恢复始终要求原管理员持有恢复码。 */
export async function initialize(
  action: "setup" | "recover", input: unknown, token: string, agent: string, request: Request,
): Promise<Login> {
  const installing = action === "setup";
  const data = (installing ? registration : initial).parse(input);
  const { origin } = localConfig();
  const key = loginKey(data.username);
  /** 哈希前预检与提交时复核同一凭据。首次创建没有旧管理员编号。 */
  function approved(db: DatabaseSync): string | undefined {
    if (installing) {
      if (!setupReady(db, request, data.code))
        throw new RequestError(403, "初始化授权无效或已过期，请重新获取。");
      return;
    }
    const grant = data.code && db.prepare(`SELECT u.id FROM account_organizations o JOIN account_users u ON u.id=o.founder
        WHERE u.login=? AND o.origin=? AND o.recovery=? AND u.enabled=1 AND u.role='admin'`).get(key, origin, digest(data.code));
    if (!grant) throw new RequestError(403, "账户或一次性凭据无效，请重新核对。");
    return String(grant.id);
  }
  withAccounts(approved);
  const encoded = await hashPassword(data.password);
  const recoveryCode = randomBytes(24).toString("base64url");
  return withAccounts(/** 原子接管或恢复历史经营主体。 */ (db): Login => atomic(db, /** 仅在锁内消费凭据。 */ (): Login => {
    const id = approved(db) ?? randomUUID();
    if (installing) {
      const owner = legacyOwner();
      db.prepare("INSERT INTO account_organizations VALUES(?,?,?,?,?)")
        .run(owner, legacyContentOwner(), origin, id, digest(recoveryCode));
      db.prepare(`INSERT INTO account_users(id,owner,username,login,password,role,enabled,permissions)
        VALUES(?,?,?,?,?,'admin',1,'[]')`).run(id, owner, data.username, key, encoded);
      db.exec("DELETE FROM account_bootstrap");
    } else {
      db.prepare("UPDATE account_users SET password=?,revision=revision+1 WHERE id=?").run(encoded, id);
      db.prepare("UPDATE account_organizations SET recovery=? WHERE founder=?").run(digest(recoveryCode), id);
      db.prepare("DELETE FROM account_sessions WHERE user_id=?").run(id);
      db.prepare("DELETE FROM account_attempts WHERE key=?").run(digest("login/" + key));
    }
    audit(db, data.username, installing ? "初始化工作台" : "恢复管理员账户", data.username);
    return { ...issueSession(db, id, token, agent, false), recoveryCode };
  }));
}

/** 对不存在的账户同样执行慢校验，禁用、错误和已改密使用一致的失败响应。 */
export async function signIn(input: unknown, token: string, agent: string): Promise<Login> {
  const data = login.parse(input);
  const key = loginKey(data.username);
  const challenge = "login/" + key;
  const started = reserve(challenge);
  const row = withAccounts(/** 限定本机工作台的经营主体。 */ (db) => db.prepare(
    "SELECT u.id,u.revision,u.password FROM account_users u JOIN account_organizations o ON o.owner=u.owner WHERE u.login=? AND o.origin=?",
  ).get(key, localConfig().origin));
  let correct = false;
  if (row) correct = await verifyPassword(String(row.password), data.password);
  else await hashPassword(data.password);
  const result = withAccounts(/** 认证期间发生改密或权限变化则要求重试。 */ (db): Login | null =>
    atomic(db, /** 最新版本和账户状态决定是否签发。 */ (): Login | null => {
      if (!correct || !row || !db.prepare("SELECT 1 FROM account_users WHERE id=? AND revision=? AND enabled=1")
        .get(String(row.id), Number(row.revision))) {
        audit(db, "未登录", "登录失败", data.username);
        return null;
      }
      verified(db, challenge, started);
      return issueSession(db, String(row.id), token, agent, data.trusted);
    }));
  if (!result) throw new RequestError(401, "账号或密码有误，或账户已停用。");
  return result;
}

/** 高风险修改前确认本人的现有密码，写事务内还须复核同一会话。 */
export async function confirmPassword(token: string, current: string, adminOnly: boolean): Promise<AccountIdentity> {
  const { actor, encoded } = withAccounts(/** 只为已登录且具备权限的操作者取出校验数据。 */ (db) => {
    const actor = identityFor(db, token);
    if (adminOnly && actor.role !== "admin") throw new RequestError(403, "只有管理员可以管理用户。");
    const row = db.prepare("SELECT password FROM account_users WHERE id=?").get(actor.userId);
    return { actor, encoded: String(row?.password) };
  });
  const challenge = "confirm/" + actor.userId;
  const started = reserve(challenge);
  const correct = await verifyPassword(encoded, current);
  withAccounts(/** 记录失败原因，永不写入密码。 */ (db): void => {
    if (correct) verified(db, challenge, started);
    else audit(db, actor.username, "身份复核失败", actor.username);
  });
  if (!correct) throw new RequestError(403, "当前账户密码不正确。");
  return actor;
}

/** 本人改密后，包括当前设备在内的全部登录均失效。 */
export async function changePassword(token: string, input: unknown): Promise<void> {
  const data = z.object({ currentPassword: z.string().min(1).max(128), password }).strict().parse(input);
  await confirmPassword(token, data.currentPassword, false);
  const encoded = await hashPassword(data.password);
  withAccounts(/** 改密与撤销媒体授权共用提交边界。 */ (db): void => atomic(db, /** 拒绝已退出请求。 */ (): void => {
    const actor = identityFor(db, token);
    db.prepare("UPDATE account_users SET password=?, revision=revision+1 WHERE id=?").run(encoded, actor.userId);
    db.prepare("DELETE FROM account_sessions WHERE user_id=?").run(actor.userId);
    audit(db, actor.username, "修改密码", actor.username);
  }));
}
