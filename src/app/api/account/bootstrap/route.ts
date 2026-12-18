/** 仅在本站接收安装页面从 URL 片段提取的单次凭据。读取页面本身不会兑换授权。 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { exchangeSetupLink } from "@/server/account/bootstrap";
import { localAccounts } from "@/server/account/database";
import { readToken } from "@/server/account/session";
import { boundedBody, RequestError } from "@/server/request";

export const runtime = "nodejs";

/** 与工作台登录使用同一来源校验，禁止缓存与回显安装凭据。 */
export async function POST(request: Request): Promise<Response> {
  let response: NextResponse;
  try {
    if (!localAccounts()) throw new RequestError(404, "演示模式没有本地账户。");
    readToken(request);
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json")
      throw new RequestError(415, "请从工作台初始化入口访问。");
    response = exchangeSetupLink(JSON.parse((await boundedBody(request, 1024)).toString("utf8")));
  } catch (error) {
    const malformed = error instanceof SyntaxError || error instanceof z.ZodError;
    if (!malformed && !(error instanceof RequestError))
      console.error("[本地账户] 初始化链接兑换失败", error instanceof Error ? error.name : "unknown");
    const known = error instanceof RequestError ? error : new RequestError(malformed ? 400 : 503,
      malformed ? "初始化链接无效，请检查完整链接。" : "暂时无法验证初始化链接，请稍后重试。");
    response = NextResponse.json({ error: known.message }, { status: known.status });
  }
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
}
