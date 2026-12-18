/** 使用隔离 SQLite、真实 HTTP 处理器和 HttpOnly 凭据验证经营权限。仅供 Node 测试调用。 */
import { NextRequest } from "next/server";
import { vi } from "vitest";
import type { AccountIdentity } from "@/domain/account";
import { requireAccount } from "@/server/account/session";
import { prepareInstallation } from "@/server/account/database";
import { GET, POST } from "@/app/api/account/[action]/route";

/** 合成测试账号专用密码。 */
export const testPassword = "demo-testing-456!";

/** 按照正式部署的入口约束发送请求；GET 请求的 body 传 undefined。 */
export function accountRequest(action: string, body?: unknown, cookie = ""): Promise<Response> {
  const origin = process.env.MERCHANT_ORIGIN!;
  const request = new NextRequest(origin + "/api/account/" + action, {
    method: body === undefined ? "GET" : "POST",
    headers: { host: new URL(origin).host, origin, cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return (body === undefined ? GET : POST)(request, { params: Promise.resolve({ action }) });
}

/** 创建旧经营主体的首名管理员。调用方负责私有临时目录、业务目录和清理环境变量。 */
export async function setupAccount(dir: string, origin = "http://localhost:3000"): Promise<{
  cookie: string; account: AccountIdentity; recoveryCode: string;
}> {
  vi.stubEnv("MERCHANT_ACCESS_DIR", dir);
  vi.stubEnv("MERCHANT_ORIGIN", origin);
  const response = await accountRequest("setup", { code: prepareInstallation(), username: "owner", password: testPassword });
  if (!response.ok) throw new Error("初始化失败 " + response.status);
  const cookie = response.headers.get("set-cookie")!.split(";")[0];
  const account = requireAccount(new Headers({ host: new URL(origin).host, cookie }));
  return { cookie, account, recoveryCode: (await response.json()).recoveryCode };
}
