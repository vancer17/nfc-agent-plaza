/**
 * 首次安装的单次链接。将安装码原子轮换为仅当前浏览器持有的临时凭据。
 * 复用原引导记录和有效期，重发、过期或创建成功后，旧链接与旧浏览器均无权接管。
 */
import "server-only";
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { NextResponse } from "next/server";
import { z } from "zod";
import { RequestError } from "@/server/request";
import { digest, localConfig, withAccounts } from "./database";
import { readToken } from "./session";

/** 安装工具生成 24 个随机字节，使用不带填充的 Base64URL 编码。 */
export const setupCode = z.string().trim().regex(/^[\w-]{32}$/);

/** 安装临时凭据独立于正常登录，HTTPS 下沿用主机限定前缀。 */
function setupCookie(response: NextResponse, value: string, maxAge: number): void {
  const { cookie, secure } = localConfig();
  response.cookies.set(cookie + "Setup", value, {
    path: "/", httpOnly: true, sameSite: "strict", secure, maxAge,
  });
}

/** 首位管理员创建后立即清理浏览器中的临时凭据。 */
export function clearSetupCookie(response: NextResponse): void {
  setupCookie(response, "", 0);
}

/** 链接与备用码共享一次领取机会。单条条件更新只允许一个浏览器获得新凭据。 */
export function exchangeSetupLink(input: unknown): NextResponse {
  const { code } = z.object({ code: setupCode }).strict().parse(input);
  const { origin } = localConfig();
  const raw = randomBytes(32).toString("base64url");
  const row = withAccounts(/** 通过前缀区分原始安装码和浏览器授权。 */ (db) =>
    db.prepare(`UPDATE account_bootstrap SET proof=? WHERE singleton=1 AND origin=? AND proof=? AND expires>?
      RETURNING expires`).get("browser:" + digest(raw), origin, digest(code), Date.now()));
  if (!row) throw new RequestError(403, "初始化链接已过期或已使用，请重新获取。");
  const response = NextResponse.json({ ok: true });
  setupCookie(response, raw, Math.max(0, Math.ceil((Number(row.expires) - Date.now()) / 1000)));
  return response;
}

/** 状态查询只验证本站临时 Cookie。创建时允许显式使用尚未兑换的备用码，写事务内再次检查。 */
export function setupReady(db: DatabaseSync, request: Request, code?: string): boolean {
  const { origin, cookie } = localConfig();
  const token = code === undefined ? readToken(request, cookie + "Setup") : "";
  if (!code && !token) return false;
  const proof = code ? digest(code) : "browser:" + token;
  return !!db.prepare("SELECT 1 FROM account_bootstrap WHERE singleton=1 AND origin=? AND proof=? AND expires>?")
    .get(origin, proof, Date.now());
}
