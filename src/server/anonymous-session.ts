/** 匿名顾客的有限期会话。只保存随机凭据摘要，不建立顾客账户。 */
import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { RequestError } from "@/server/request";

export const ANONYMOUS_SESSION_TTL_SECONDS = 24 * 60 * 60;

/** 会话恢复窗口以服务端时钟为准；配置最多保留七天。 */
export function anonymousSessionTtlSeconds(): number {
  const hours = Number(process.env.ANONYMOUS_SESSION_TTL_HOURS ?? 24);
  return Number.isFinite(hours) && hours >= 1 && hours <= 168
    ? Math.floor(hours * 3600) : ANONYMOUS_SESSION_TTL_SECONDS;
}

interface SessionOptions {
  cookieName: string;
  path: string;
  create?: boolean;
}

/** 校验本次会话。旧未登记凭据、过期凭据只能在读取入口换发，不能恢复为永久身份。 */
export function resolveAnonymousSession(
  db: DatabaseSync,
  request: Request,
  { cookieName, path, create = false }: SessionOptions,
): { owner: string; cookie?: string } {
  db.exec(`CREATE TABLE IF NOT EXISTS anonymous_sessions (
    cookie_name TEXT NOT NULL, credential TEXT NOT NULL, expires_at INTEGER NOT NULL,
    PRIMARY KEY(cookie_name,credential));`);
  const token = request.headers.get("cookie")?.split(";").map(part => part.trim())
    .find(part => part.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  const now = Date.now();
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    const owner = createHash("sha256").update(token).digest("hex");
    const row = db.prepare("SELECT expires_at FROM anonymous_sessions WHERE cookie_name=? AND credential=?")
      .get(cookieName, owner);
    if (row && Number(row.expires_at) > now) return { owner };
  }
  if (!create) throw new RequestError(401, "本次匿名会话已结束，请重新打开入口后再试。");
  const secret = randomBytes(32).toString("hex");
  const owner = createHash("sha256").update(secret).digest("hex");
  const ttl = anonymousSessionTtlSeconds();
  db.prepare("INSERT INTO anonymous_sessions(cookie_name,credential,expires_at) VALUES(?,?,?)")
    .run(cookieName, owner, now + ttl * 1000);
  const secure = new URL(request.url).protocol === "https:" ||
    request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https";
  return {
    owner,
    cookie: cookieName + "=" + secret + "; HttpOnly; Path=" + path +
      "; SameSite=Lax; Max-Age=" + ttl + (secure ? "; Secure" : ""),
  };
}
