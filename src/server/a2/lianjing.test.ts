/** 连镜 HTTP 边界错误，不共享不同测试账号的服务探测缓存。 */
import { afterEach, expect, it, vi } from "vitest";
import { LianjingClient } from "./lianjing";

afterEach(() => vi.unstubAllGlobals());

it.each([
  { status: 503, code: 68003, message: "AI 生成服务配置异常，请联系商家", transient: false },
  { status: 403, code: 10004, message: "AI 生成服务配置异常，请联系商家", transient: false },
  { status: 200, code: 40001, message: "AI 生成服务额度不足，请联系商家", transient: false },
  { status: 400, code: 68002, message: "参考素材不可用，请重新选择照片", transient: false },
  { status: 400, code: 68008, message: "分镜内容过长，请精简后重试", transient: false },
  { status: 400, code: 99999, message: "出片请求未完成，请联系商家核对生成服务", transient: false },
  { status: 429, code: null, message: "AI 生成服务繁忙，请稍后重试", transient: true },
  { status: 502, code: null, message: "AI 生成服务连接异常，请稍后重试", transient: true },
])("连镜 HTTP $status 业务码 $code 只返回本地文案并区分可重试错误", async ({ status, code, message, transient }) => {
  const client = new LianjingClient({ base: "https://example.invalid", username: "test-" + status + "-" + code, password: "", video: "", vision: "" });
  const msg = "provider error: 10.0.0.1:8080 password=internal /srv/private.key";
  const response = code === null ? new Response(msg, { status }) : Response.json({ code, msg }, { status });
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ code: 0, data: { token: "fake", expire_at: 0 } }))
    .mockResolvedValueOnce(response));
  await expect(client.capabilities()).rejects.toMatchObject({ message, transient });
});
