/** 工作台监控访问控制。共享 Demo 的门店归属检查之外，额外校验本机独立访问码。 */
import "server-only";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import type { MonitorSource } from "@/domain/monitor";
import { ShopError } from "@/server/shops/http";
import { readPrivateConfig, type PrivateMonitorConfig } from "./config";
import { activeMonitorSession, registerMonitorSession, revokeMonitorSession } from "./repository";

const COOKIE = "plaza_monitor";
const lifetime = 8 * 60 * 60;

/** 屏蔽私有文件路径、账号和设备地址。 */
export async function privateConfig(): Promise<PrivateMonitorConfig> {
  try { return await readPrivateConfig(); }
  catch {
    throw new ShopError(503, "监控未配置或配置不可用，请在边缘设备执行 npm run monitor:setup 并检查配置权限。");
  }
}

/** 从已核验会话的同一份私有配置取出指定门店的源别名。 */
export function listMonitorSources(shopId: string, { sources }: PrivateMonitorConfig): MonitorSource[] {
  return sources.filter(s => s.shopId === shopId).map(({ id, label, sub }) => ({ id, label, hasSub: !!sub }));
}

/** 生成带有效期的监控会话签名，访问码轮换会使原会话失效。 */
function signature(key: string, id: string, expiry: string): string {
  return createHmac("sha256", key).update("monitor/session/" + id + "/" + expiry).digest("hex");
}

/** 旧的无编号 Cookie 无法精确撤销，升级后须重新解锁。 */
function sessionCookie(request: Request): RegExpMatchArray | null {
  const cookie = request.headers.get("cookie")?.split(";").map(/** 去除分隔空格。 */ pair => pair.trim())
    .find(/** 仅取监控台的 Cookie。 */ pair => pair.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
  return cookie?.match(/^([a-f0-9]{32})\.(\d{13})\.([a-f0-9]{64})$/) ?? null;
}

/** 以定长比较匹配十六进制访问码或会话签名。 */
function matches(actual: string, expected: string): boolean {
  const value = Buffer.from(actual);
  const reference = Buffer.from(expected);
  return value.length === reference.length && timingSafeEqual(value, reference);
}

/** 核验访问码后签发 HttpOnly 会话，传入 null 时立即清除当前浏览器会话。 */
export async function monitorSession(request: Request, key: string | null): Promise<Response> {
  const expires = key === null ? 0 : Date.now() + lifetime * 1000;
  if (key !== null && !matches(key, (await privateConfig()).accessKey)) throw new ShopError(401, "监控访问码不正确。");
  const previous = sessionCookie(request);
  if (previous) revokeMonitorSession(previous[1]);
  let cookie = "";
  if (key !== null) {
    const id = randomBytes(16).toString("hex");
    registerMonitorSession(id, expires);
    cookie = id + "." + expires + "." + signature(key, id, String(expires));
  }
  const response = NextResponse.json({ expires });
  response.cookies.set(COOKIE, cookie, {
    path: "/api/merchant", httpOnly: true, sameSite: "strict", secure: new URL(request.url).protocol === "https:",
    maxAge: key === null ? 0 : lifetime,
  });
  return response;
}

/** 无有效会话不得枚举机位或协商视频。 */
export async function requireMonitorAccess(request: Request): Promise<PrivateMonitorConfig> {
  const match = sessionCookie(request);
  const config = await privateConfig();
  if (!match || Number(match[2]) <= Date.now() || !matches(match[3], signature(config.accessKey, match[1], match[2]))
      || !activeMonitorSession(match[1])) {
    throw new ShopError(401, "请先验证监控访问码。");
  }
  return config;
}
