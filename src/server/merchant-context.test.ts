// @vitest-environment node
/** 真实 Cookie 和临时 SQLite 验收。首次绑定历史数据，其他账号、游客和已撤销设备不能读取。 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/auth/[action]/route";
import { GET as shops } from "@/app/api/merchant/shops/route";
import { GET as detail } from "@/app/api/merchant/shops/[id]/route";
import { GET as monitor } from "@/app/api/merchant/monitor/route";
import { GET as replies } from "@/app/api/b2/workspace/route";
import { createShop, withShopDb } from "@/server/shops/store";
import { initializeA1Funnel } from "@/server/shops/a1-funnel";
import { getSessionInfo, resolveMerchantContext } from "./merchant-context";

let directory: string;
const origin = "http://127.0.0.1:3189";
const owner = "existing-owner";
const credentials = { username: "Original", password: "sample-login-12345" };
const account = { ...credentials, displayName: "原有门店" };
const headers = { "x-plaza-local-peer": "1", host: "127.0.0.1:3189", "content-type": "application/json", origin };
const cookie = (r: Response) => r.headers.get("set-cookie")!.split(";")[0];
const request = (cookie = "") => new Request(origin, { headers: { ...headers, cookie } });
const context = (action: string) => ({ params: Promise.resolve({ action }) });
const post = (action: string, data: object, cookie = "", extra = {}) => POST(new Request(origin + "/api/auth/" + action, {
  method: "POST", body: JSON.stringify(data), headers: { ...headers, cookie, ...extra },
}), context(action));

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "merchant-context-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("A2_DATA_DIR", directory);
  vi.stubEnv("PLAZA_MONITOR_CONFIG", join(directory, "monitor.json"));
  vi.stubEnv("PLAZA_LAN_SETUP_CIDR", "");
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  vi.stubEnv("DEMO_CONTENT_OWNER", "legacy-content");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

/** 模拟本机 HTTPS 代理覆盖后的请求。peer 标记由 Node 连接产生，浏览器不负责设置。 */
function lanRequest(overrides: Record<string, string> = {}): Headers {
  const host = "192.168.50.20:3189";
  return new Headers({
    ...headers, host, origin: "https://" + host, "x-forwarded-host": host,
    "x-forwarded-proto": "https", "x-forwarded-port": "3189",
    "x-real-ip": "192.168.50.30", "x-forwarded-for": "192.168.50.30", ...overrides,
  });
}

/** 用真实注册入口验证前端可见性和后端权限始终一致。 */
function registerLan(source: Headers, username: string = account.username): Promise<Response> {
  return POST(new Request("https://192.168.50.20:3189/api/auth/register", {
    method: "POST", headers: source, body: JSON.stringify({ ...account, username, setup: true }),
  }), context("register"));
}

/** 只对显式配置的站点放开初始化。 */
function enableLan(): void {
  vi.stubEnv("PLAZA_LAN_SETUP_CIDR", "192.168.50.0/24");
  vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", "https://192.168.50.20:3189");
}

it("空站允许可信局域网开户，首登并发只成功一次且不继承旧归属，后续仍可正常注册", async () => {
  const source = lanRequest();
  expect(getSessionInfo(source).canSetup).toBe(false);
  enableLan();
  withShopDb(initializeA1Funnel);
  const page = lanRequest();
  page.delete("origin");
  expect(getSessionInfo(page)).toMatchObject({ setup: true, canSetup: true, lanSetup: true });
  const results = await Promise.all([registerLan(source), registerLan(source, "other")]);
  expect(results.map(r => r.status).sort()).toEqual([201, 409]);
  const created = results.find(r => r.status === 201)!;
  expect(created.headers.get("set-cookie")).toContain("Secure");
  const first = resolveMerchantContext(request(cookie(created)));
  expect(first.owner).toBe(first.userId);
  expect(first.contentOwner).toBe(first.userId);
  expect(getSessionInfo(source)).toMatchObject({ setup: false, canSetup: false, lanSetup: false });
  expect((await registerLan(source, "stale")).status).toBe(409);
  expect((await post("register", { ...account, username: "later" })).status).toBe(201);
});

it("非可信网段、非本机代理、错配的来源和不安全的协议均不能初始化", async () => {
  enableLan();
  for (const source of [
    lanRequest({ "x-real-ip": "192.168.51.1", "x-forwarded-for": "192.168.51.1" }),
    lanRequest({ "x-plaza-local-peer": "0" }),
    lanRequest({ "x-forwarded-for": "192.168.50.30, 192.168.50.31" }),
    lanRequest({ "x-forwarded-proto": "http" }), lanRequest({ "x-forwarded-host": "other" }),
    lanRequest({ host: "other" }), lanRequest({ origin: "http://192.168.50.20:3189" }),
    lanRequest({ forwarded: "for=192.168.50.30" }),
  ]) expect(getSessionInfo(source).canSetup).toBe(false);
  const source = lanRequest();
  source.delete("origin");
  expect((await registerLan(source)).status).toBe(403);
  expect((await registerLan(lanRequest({ "x-plaza-local-peer": "0" }))).status).toBe(403);
  for (const range of ["0.0.0.0/0", "192.168.0.0/15", "192.168.50.0/33", "invalid"]) {
    vi.stubEnv("PLAZA_LAN_SETUP_CIDR", range);
    expect(getSessionInfo(lanRequest()).canSetup).toBe(false);
  }
});

it("页面打开后出现旧门店，写事务重新拒绝局域网认领，本机仍能继承", async () => {
  enableLan();
  expect(getSessionInfo(lanRequest()).canSetup).toBe(true);
  createShop(owner, { name: "原门店", category: "other" });
  expect((await registerLan(lanRequest())).status).toBe(403);
  expect(getSessionInfo(lanRequest()).canSetup).toBe(false);
  const result = await post("register", { ...account, setup: true });
  expect(resolveMerchantContext(request(cookie(result))).owner).toBe(owner);
});

it("旧内容、私有机位或已认领后删除的首店都不属于全新站点", () => {
  enableLan();
  const database = new DatabaseSync(join(directory, "library.sqlite"));
  try {
    database.exec("CREATE TABLE records(id TEXT); INSERT INTO records VALUES ('legacy')");
    expect(getSessionInfo(lanRequest()).canSetup).toBe(false);
    database.exec("DELETE FROM records");
  } finally { database.close(); }
  const config = join(directory, "monitor.json");
  const source = { shopId: "old", id: "cam", label: "入口", main: "rtsp://example.com/1" };
  writeFileSync(config, JSON.stringify({ accessKey: "a".repeat(48), sources: [source] }), { mode: 0o600 });
  expect(getSessionInfo(lanRequest()).canSetup).toBe(false);
  writeFileSync(config, JSON.stringify({ accessKey: "a".repeat(48), sources: [] }));
  expect(getSessionInfo(lanRequest()).canSetup).toBe(true);
  withShopDb(db => db.exec("CREATE TABLE monitor_first_shop(id TEXT); INSERT INTO monitor_first_shop VALUES ('old')"));
  expect(getSessionInfo(lanRequest()).canSetup).toBe(false);
});

it("游客、伪造 owner 与旧监控 Cookie 均不能读取经营接口", async () => {
  const guest = request("plaza_monitor=old; shop_manager=" + "a".repeat(64));
  expect(getSessionInfo(guest.headers)).toMatchObject({ user: null, setup: true, canSetup: true });
  guest.headers.set("X-Merchant-Owner", owner);
  for (const handler of [shops, monitor, replies]) expect((await handler(guest)).status).toBe(401);
  expect((await post("register", account, "", { "x-plaza-local-peer": "0" })).status).toBe(403);
  expect((await post("register", account, "", { "x-forwarded-for": "192.168.1.7" })).status).toBe(403);
  expect((await post("register", account, "", { origin: "https://outside.test" })).status).toBe(403);
  expect((await post("register", { ...account, owner })).status).toBe(422);
});

it("首次绑定原门店与内容库，后续注册严格隔离，账号名大小写不敏感", async () => {
  const prior = createShop(owner, { name: "原门店", category: "restaurant" });
  createShop("separate", { name: "其他门店", category: "hotel" });
  const result = await post("register", account);
  expect(result.status).toBe(201);
  expect(result.headers.get("set-cookie")).toMatch(/HttpOnly/);
  expect(result.headers.get("set-cookie")).toContain("Max-Age=86400");
  const first = request(cookie(result));
  // Next 的只读 Headers 适配器自身也有 headers 字段。
  expect(resolveMerchantContext(Object.assign(first.headers, { headers: {} })).owner).toBe(owner);
  expect(resolveMerchantContext(first)).toMatchObject({ mode: "user", owner, contentOwner: "legacy-content" });
  expect((await (await shops(first)).json()).shops).toEqual([prior]);
  expect((await post("register", { ...account, username: "original" })).status).toBe(409);
  const second = request(cookie(await post("register", { ...account, username: "second" })));
  expect(resolveMerchantContext(second).owner).not.toBe(owner);
  expect((await (await shops(second)).json()).shops).toEqual([]);
  expect((await detail(second, { params: Promise.resolve({ id: prior.merchant.id }) })).status).toBe(404);
  const view = await (await GET(first, context("session"))).json();
  expect(Object.keys(view.user).sort()).toEqual(["displayName", "id", "username"]);
  expect(view.setup).toBe(false);
});

it("同一账号多设备独立登录、远程撤销、到期与退出，服务端不保存明文", async () => {
  const first = cookie(await post("register", account));
  const mobile = await post("login", { ...credentials, remember: true }, "", { "user-agent": "Android Chrome" });
  expect(mobile.headers.get("set-cookie")).toContain("Max-Age=2592000");
  const second = cookie(mobile);
  expect(second).not.toBe(first);
  const { devices } = await (await GET(request(first), context("devices"))).json();
  expect(devices).toHaveLength(2);
  expect(devices[0].current).toBe(true);
  expect(devices[1].name).toContain("Android");
  const stranger = cookie(await post("register", { ...account, username: "another" }));
  await post("revoke", { id: devices[1].id }, stranger);
  expect((await shops(request(second))).status).toBe(200);
  await post("revoke", { id: devices[1].id }, first);
  expect((await shops(request(second))).status).toBe(401);
  expect((await shops(request(first))).status).toBe(200);
  withShopDb(db => {
    const data = JSON.stringify(db.prepare("SELECT * FROM users JOIN user_sessions ON users.id=user_sessions.user_id").all());
    expect(data).not.toContain(credentials.password);
    expect(data).not.toContain(first.split("=")[1]);
    db.prepare("UPDATE user_sessions SET expires_at=0 WHERE id=?").run(devices[0].id);
  });
  expect((await shops(request(first))).status).toBe(401);
  await post("logout", {}, stranger);
  expect((await shops(request(stranger))).status).toBe(401);
});

it("改密要求原密码，轮换恢复码、注销所有旧凭据，恢复码仅能使用一次", async () => {
  const created = await post("register", account);
  const first = cookie(created);
  const { recoveryCode: previous } = await created.json();
  const other = cookie(await post("login", credentials));
  const password = "replacement-54321";
  expect((await post("password", { currentPassword: "wrong", password }, first)).status).toBe(403);
  const changed = await post("password", { currentPassword: credentials.password, password }, first);
  const { recoveryCode } = await changed.json();
  expect(recoveryCode).not.toEqual(previous);
  for (const stale of [first, other]) expect((await shops(request(stale))).status).toBe(401);
  expect((await shops(request(cookie(changed)))).status).toBe(200);
  expect((await post("login", credentials)).status).toBe(401);
  expect((await post("recover", { ...credentials, recoveryCode: previous })).status).toBe(403);
  expect((await post("recover", { ...credentials, recoveryCode })).status).toBe(200);
  expect((await post("recover", { ...credentials, recoveryCode })).status).toBe(403);
  expect((await shops(request(cookie(changed)))).status).toBe(401);
});
