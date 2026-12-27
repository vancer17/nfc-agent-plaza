/** A2 入队边界。通过隔离 SQLite、真实会话及回环模拟连镜检查缓存、授权和建单幂等。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { register } from "@/server/auth/accounts";
import { createShop, saveShop } from "@/server/shops/store";
import { GET, POST } from "./route";

// 任务调度单独测试，此处只允许请求回环登录和只读能力接口。
vi.mock("@/server/a2/generation-worker", /** 停止后台付费消费。 */ () => ({ startGenerationWorker: vi.fn() }));

let dir: string, card: string, cookie: string;

/** 初始化独立测试库，确保外部连镜配置不会被使用。 */
beforeEach(async (): Promise<void> => {
  dir = mkdtempSync(join(tmpdir(),"plaza-a2-preflight-"));
  vi.stubEnv("PLAZA_CONFIG_FILE","");
  vi.stubEnv("A2_DATA_DIR", join(dir,"media"));
  vi.stubEnv("SHOP_DATA_DIR", join(dir,"shops"));
  vi.stubEnv("DEMO_MERCHANT_OWNER","test");
  vi.stubEnv("A2_LIANJING_ENV_FILE",join(dir,"unused.env"));
  vi.stubEnv("A2_LIANJING_USERNAME","test");
  vi.stubEnv("A2_LIANJING_PASSWORD","");
  vi.stubEnv("A2_LIANJING_BASE_URL","");
  vi.stubEnv("A2_LIANJING_TEXT_MODEL","a2-vision");
  vi.stubEnv("A2_LIANJING_VIDEO_MODEL","wan3.0-video");
  const shop = createShop("test",{name:"门店",category:"other"});
  card = saveShop("test", shop.merchant.id,{...shop, status:"active",enabledApps:["a2"]}).cards[0].cardId;
  const response = await GET(new Request("http://localhost/api/a2/generations?cardId=" + card));
  cookie = response.headers.get("set-cookie")!.split(";")[0];
});

/** 删除本例创建的库并复原配置。 */
afterEach((): void => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir,{recursive:true,force:true});
});

/** 发起同一创作内容的新建或幂等重试，Cookie 同时支持匿名创作和正式用户。 */
function submit(requestId: string, session = cookie): Promise<Response> {
  return POST(new Request("http://localhost/api/a2/generations", {
    method:"POST",headers:{cookie:session,"content-type":"application/json"},
    body:JSON.stringify({cardId:card,requestId,mode:"review",intent:"门店介绍",customerAssetIds:[],merchantPhotoIds:[]}),
  }));
}

/** 真实历史入口应独立于连镜可用性。 */
async function history(): Promise<unknown[]> {
  const response = await GET(new Request("http://localhost/api/a2/generations?cardId=" + card, {headers:{cookie}}));
  expect(response.status).toBe(200);
  return (await response.json()).jobs;
}

it("缺少连镜时拒绝建单，顾客和本店经营端分别收到合适提示", /** 不泄露运维信息且不写入任务。 */ async (): Promise<void> => {
  const guest = await submit(randomUUID());
  expect(guest.status).toBe(503);
  expect(await guest.json()).toMatchObject({code:"generation_not_ready",error:expect.not.stringContaining("连镜")});
  const user = await register(new Headers({host:"localhost","x-plaza-local-peer":"1"}),
    {username:"tester",displayName:"测试",password:"test-password"});
  const owner = await submit(randomUUID(), cookie+"; plaza_session="+user.token);
  expect(owner.status).toBe(503);
  expect(await owner.json()).toMatchObject({error:expect.stringContaining("连镜地址")});
  expect(await history()).toEqual([]);
});

it("并发探测共享，故障缓存过期后恢复，幂等重试与历史不受配置撤回影响", /** 通过本机 HTTP 核对调用次数与请求范围。 */ async (): Promise<void> => {
  let ready = false, alias = "fallback";
  const paths:string[] = [];
  const server = createServer(/** 只实现连镜登录、能力和模型查询，不创建任何上游项目。 */ (request: IncomingMessage, response: ServerResponse): void => {
    paths.push(request.url ?? "");
    const login = request.url === "/api/v1/auth/login";
    const models = [
      {key:"a2-vision",kind:"agent",capabilities:{vision:true}},
      {key:alias,kind:"video",capabilities:{ops:["omni","t2v"]}},
    ];
    const data = login ? {token:"test",expire_at:Date.now()/1000 + 3600} :
      request.url === "/api/v1/models" ? models : {visit_text:true,project_idempotency:ready};
    response.writeHead(200,{"content-type":"application/json"});
    response.end(JSON.stringify({code:0,data}));
  });
  await new Promise<void>(/** 仅监听回环地址的临时端口。 */ (resolve): void => { server.listen(0,"127.0.0.1",resolve); });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("回环测试端口不可用");
    vi.stubEnv("A2_LIANJING_BASE_URL","http://127.0.0.1:" + address.port + "/api/v1");
    vi.stubEnv("A2_LIANJING_PASSWORD","test");
    const key = randomUUID();
    const attempts = await Promise.all([submit(key),submit(key)]);
    for (const result of attempts) expect(result.status).toBe(503);
    ready = true;
    expect((await submit(key)).status).toBe(503);
    expect(paths).toEqual(["/api/v1/auth/login","/api/v1/marketing/options"]);
    expect(await history()).toEqual([]);
    const now = vi.spyOn(Date,"now").mockReturnValue(Date.now()+5000);
    expect((await submit(key)).status).toBe(503);
    expect(await history()).toEqual([]);
    alias = "wan3.0-video";
    expect((await submit(key)).status).toBe(503);
    now.mockReturnValue(Date.now()+5000);
    for (const response of await Promise.all([submit(key),submit(key)])) expect(response.status).toBe(202);
    expect(paths).toEqual(["/api/v1/auth/login","/api/v1/marketing/options",
      "/api/v1/marketing/options","/api/v1/models","/api/v1/marketing/options","/api/v1/models"]);
    vi.stubEnv("A2_LIANJING_PASSWORD","");
    expect((await submit(key)).status).toBe(202);
    expect((await submit(randomUUID())).status).toBe(503);
    expect(await history()).toHaveLength(1);
  } finally { server.close(); server.closeAllConnections(); }
});
