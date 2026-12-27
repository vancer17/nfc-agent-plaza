/** 连镜 HTTP 边界错误，不共享不同测试账号的服务探测缓存。 */
import { afterEach, expect, it, vi } from "vitest";
import { LianjingClient } from "./lianjing";

afterEach(/** 清理本例的本地网络替身及截止时间。 */ (): void => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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

/** 仅测试本地模拟响应中的账号可见模型，不能发起生成。 */
function readinessClient(username: string): LianjingClient {
  return new LianjingClient({base:"https://example.invalid",username,password:"",vision:"vision",video:"video"});
}

/** 登录和工作室均正常时，模型能力仍需独立确认。 */
function readyWorkspace(): ReturnType<typeof vi.fn<typeof fetch>> {
  return vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({code:0,data:{token:"test",expire_at:Date.now()/1000+3600}}))
    .mockResolvedValueOnce(Response.json({code:0,data:{visit_text:true,project_idempotency:true}}));
}

it.each([
  {user:"wrong-agent",agent:"other",vision:true,ops:["omni","t2v"]},
  {user:"no-vision",agent:"vision",vision:false,ops:["omni","t2v"]},
  {user:"no-text",agent:"vision",vision:true,ops:["omni"]},
  {user:"no-image",agent:"vision",vision:true,ops:["t2v"]},
])("拒绝指定模型缺失或能力不全的账号 $user", /** 不接受报价接口的默认替代模型。 */ async ({user,agent,vision,ops}): Promise<void> => {
  const data = [{key:agent,kind:"agent",capabilities:{vision}},{key:"video",kind:"video",capabilities:{ops}}];
  const service = readyWorkspace().mockResolvedValueOnce(Response.json({code:0,data}));
  vi.stubGlobal("fetch", service);
  await expect(readinessClient(user).requireReady()).rejects.toMatchObject({reason:"models"});
  expect(service).toHaveBeenCalledTimes(3);
});

it("登录、工作室和模型列表共用四秒限时，超时后的短期重试不反复探测", /** 模拟模型接口到期，并验证截止时间没有续期。 */ async (): Promise<void> => {
  const controller = new AbortController();
  const cutoff = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  const service = readyWorkspace().mockImplementationOnce(/** 模拟截止时间已到。 */ async (): Promise<Response> => {
    controller.abort();
    throw controller.signal.reason;
  });
  vi.stubGlobal("fetch", service);
  const client = readinessClient("timeout");
  await expect(client.requireReady()).rejects.toMatchObject({reason:"connection"});
  await expect(client.requireReady()).rejects.toMatchObject({reason:"connection"});
  expect(service).toHaveBeenCalledTimes(3);
  expect(cutoff).toHaveBeenCalledExactlyOnceWith(4000);
  for (const [,options] of service.mock.calls) expect(options?.signal).toBe(controller.signal);
});
