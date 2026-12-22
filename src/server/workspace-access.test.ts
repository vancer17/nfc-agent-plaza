// @vitest-environment node
/** 工作台权限隔离验收。使用临时业务库和真实登录、业务路由，所有门店与任务均为合成数据。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Permission } from "@/domain/account";
import { accountRequest, setupAccount, testPassword } from "@/test/account";
import FederationPage from "@/app/(workspace)/merchant/federation/page";
import StoreDirectoryPage from "@/app/(workspace)/merchant/stores/page";
import SystemPage from "@/app/(workspace)/merchant/system/page";
import { POST as saveRecord } from "@/app/api/a2/library/route";
import { GET as projects } from "@/app/api/a2/projects/route";
import { GET as workspace } from "@/app/api/b2/workspace/route";
import { PUT as preferences } from "@/app/api/b2/preferences/route";
import { POST as createTask } from "@/app/api/b2/tasks/route";
import { GET as task, PATCH as edit } from "@/app/api/b2/tasks/[id]/route";
import { GET as shops, POST as register } from "@/app/api/merchant/shops/route";
import { GET as detail, PUT as update } from "@/app/api/merchant/shops/[id]/route";
import { GET as notes } from "@/app/api/merchant/shops/[id]/diagnosis/notes/route";
import { identity } from "./a2/http";
import { authorizedDiagnosisStream } from "./b1/authorized-stream";
import { createB2Task, getB2Task } from "./b2/repository";
import { createShop, listOwnedShops, saveShop } from "./shops/store";
import { resolveMerchantContext, scopedShops } from "./merchant-context";
import { requireWorkspacePath } from "./workspace-page";

let directory: string;
let admin: string;
let incoming: Headers;
const origin = "http://localhost:3000";
const owner = "first-business";
const content = "/api/a2/projects?contentScope=merchant";
const directoryPath = "/api/merchant/shops";

vi.mock("next/headers", /** 仅模拟 Next 的服务端页面请求头，权限仍由真实会话决定。 */ () => ({
  headers: async (): Promise<Headers> => incoming,
}));

beforeEach(/** 每例创建私有数据库，旧归属在开通账号后保持不变。 */ async (): Promise<void> => {
  directory = mkdtempSync(join(tmpdir(), "workspace-access-"));
  vi.stubEnv("SHOP_DATA_DIR", join(directory, "shops"));
  vi.stubEnv("A2_DATA_DIR", join(directory, "a2"));
  vi.stubEnv("MONITOR_ACCESS_DIR", undefined);
  vi.stubEnv("MONITOR_ORIGIN", undefined);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  vi.stubEnv("DEMO_CONTENT_OWNER", "first-content");
  vi.stubEnv("MERCHANT_DEMO", "1");
  admin = (await setupAccount(directory, origin)).cookie;
  incoming = request("/merchant").headers;
});
afterEach(/** 临时目录不保留任何浏览器凭据或业务数据。 */ (): void => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

/** 使用与工作台一致的请求源，凭据仅置于请求头。 */
function request(path: string, cookie = "", method = "GET", value?: unknown): Request {
  return new Request(origin + path, {
    method, headers: { host: new URL(origin).host, origin, cookie, "content-type": "application/json" },
    body: JSON.stringify(value),
  });
}

/** 模拟独立的动态路由参数。 */
function route(id: string): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

/** 创建店员并经真实凭据登录，返回本次测试终端的 Cookie。 */
async function employee(shopIds: string[], permissions: Permission[]): Promise<string> {
  const account = { username: "worker", password: testPassword };
  const saved = await accountRequest("save", {
    ...account, role: "staff", enabled: true, permissions, shopIds, currentPassword: testPassword,
  }, admin);
  expect(saved.status).toBe(200);
  const login = await accountRequest("login", { ...account, trusted: false });
  expect(login.status).toBe(200);
  return login.headers.get("set-cookie")!.split(";")[0];
}

it("游客不可进入经营端，旧演示开关和归属参数不影响正式会话，顾客仍可匿名创作", async () => {
  const anonymous = request(directoryPath + "?owner=" + owner, "shop_manager=" + "a".repeat(64));
  expect((await shops(anonymous)).status).toBe(401);
  expect((await projects(request(content))).status).toBe(401);
  expect((await workspace(request("/api/b2/workspace"))).status).toBe(401);
  expect((await notes(anonymous, route("unknown"))).status).toBe(401);
  await expect(requireWorkspacePath("/merchant")).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
  const guest = await projects(request("/api/a2/projects"));
  expect(guest.status).toBe(200);
  expect(guest.headers.get("set-cookie")).toContain("a2_device=");
  vi.stubEnv("DEMO_MERCHANT_OWNER", "second-business");
  vi.stubEnv("DEMO_CONTENT_OWNER", "second-content");
  expect(identity(request(content, admin)).owner).toBe("first-content");
  expect(identity(request("/api/a2/projects", admin), true).owner).not.toBe("first-content");
  expect(resolveMerchantContext(request(directoryPath, admin)).owner).toBe(owner);
});

it("只读员工不可读取管理草稿、诊断和评价任务，撤销后直达页面不再可用", async () => {
  const store = createShop(owner, { name: "门店一", category: "restaurant" }).merchant.id;
  const cookie = await employee([store], ["store.view"]);
  incoming = request("/merchant", cookie).headers;
  expect(scopedShops(await requireWorkspacePath("/merchant"))).toHaveLength(1);
  await expect(requireWorkspacePath("/merchant/stores")).rejects.toMatchObject({ digest: expect.stringContaining("404") });
  expect((await shops(request(directoryPath, cookie))).status).toBe(403);
  expect((await detail(request(directoryPath, cookie), route(store))).status).toBe(403);
  expect((await notes(request(directoryPath, cookie), route(store))).status).toBe(403);
  expect((await workspace(request("/api/b2/workspace", cookie))).status).toBe(403);
  expect((await projects(request(content, cookie))).status).toBe(403);
  expect((await accountRequest("logout", {}, cookie)).status).toBe(200);
  await expect(requireWorkspacePath("/merchant")).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
});

it("旧互联和服务管理地址只引导正式管理员到客流共享，门店编辑权限不能取代互联授权",
  /** 校验真实会话经页面守卫后的入口和首屏权限，不依赖节点是否在线或已有门店。 */
  async (): Promise<void> => {
    const legacy = { searchParams: Promise.resolve({ tab: "services", invite: "private" }) };
    const stores = { searchParams: Promise.resolve({ tab: "federation" }) };
    const entry = "/merchant/stores?tab=federation";
    const redirect = { digest: expect.stringContaining(";" + entry + ";") };
    const login = { digest: expect.stringContaining("/login?next=" + encodeURIComponent(entry)) };
    await expect(FederationPage({ searchParams: Promise.resolve({}) })).rejects.toMatchObject(login);
    await expect(SystemPage(legacy)).rejects.toMatchObject(login);
    incoming.set("x-plaza-return", entry);
    await expect(StoreDirectoryPage(stores)).rejects.toMatchObject(login);
    incoming = request("/merchant/stores", admin).headers;
    await expect(FederationPage({ searchParams: Promise.resolve({}) })).rejects.toMatchObject(redirect);
    await expect(SystemPage(legacy)).rejects.toMatchObject(redirect);
    await expect(SystemPage({ searchParams: Promise.resolve({ tab: "services" }) })).rejects.toMatchObject(redirect);
    await expect(StoreDirectoryPage({ searchParams: Promise.resolve({ tab: "federation", token: "private" }) }))
      .rejects.toMatchObject(redirect);
    expect(await StoreDirectoryPage(stores)).toMatchObject({
      props: { children: { props: { canCreate: true, canFederate: true, initialFederation: true } } },
    });
    const repeated = { searchParams: Promise.resolve({ tab: ["federation", "federation"] }) };
    await expect(FederationPage(repeated)).rejects.toMatchObject({ digest: expect.stringContaining(";/merchant/stores;") });
    await expect(SystemPage({ searchParams: Promise.resolve({ tab: ["services", "profile"] }) }))
      .rejects.toMatchObject({ digest: expect.stringContaining("404") });
    expect(await StoreDirectoryPage(repeated)).toMatchObject({ props: { children: { props: { initialFederation: false } } } });
    const shop = createShop(owner, { name: "门店一", category: "restaurant" }).merchant.id;
    const cookie = await employee([shop], ["store.view", "store.manage"]);
    incoming = request("/merchant/stores", cookie).headers;
    const denied = { digest: expect.stringContaining("404") };
    await expect(FederationPage({ searchParams: Promise.resolve({}) })).rejects.toMatchObject(denied);
    await expect(SystemPage(legacy)).rejects.toMatchObject(denied);
    expect(await StoreDirectoryPage(stores)).toMatchObject({
      props: { canCreate: false, canFederate: false, initialFederation: false },
    });
    vi.stubEnv("MERCHANT_ACCESS_DIR", undefined);
    vi.stubEnv("MERCHANT_ORIGIN", undefined);
    await expect(FederationPage({ searchParams: Promise.resolve({}) })).rejects.toMatchObject(denied);
    await expect(SystemPage(legacy)).rejects.toMatchObject(denied);
    expect(await StoreDirectoryPage(stores)).toMatchObject({
      props: { canCreate: true, canFederate: false, initialFederation: false },
    });
  },
);

it("管理与诊断仅可操作授权门店，不能自行登记或凭路径读取同一主体其他门店", async () => {
  const local = createShop(owner, { name: "甲店", category: "restaurant" });
  const other = createShop(owner, { name: "乙店", category: "restaurant" });
  const foreign = createShop("another", { name: "外店", category: "restaurant" });
  const id = local.merchant.id;
  const cookie = await employee([id], ["store.view", "store.manage", "diagnosis.view"]);
  const list = await shops(request(directoryPath, cookie));
  expect(await list.json()).toMatchObject({ shops: [{ merchant: { id } }] });
  const read = request(directoryPath + "/" + id, cookie);
  expect((await detail(read, route(id))).status).toBe(200);
  expect((await notes(read, route(id))).status).toBe(200);
  const denied = route(other.merchant.id);
  expect((await detail(read, denied)).status).toBe(404);
  expect((await notes(read, denied)).status).toBe(404);
  expect((await update(request(directoryPath, cookie, "PUT", other), denied)).status).toBe(404);
  expect((await register(request(directoryPath, cookie, "POST", { name: "丙店", category: "hotel" }))).status).toBe(403);
  expect(listOwnedShops(owner)).toHaveLength(2);
  incoming = read.headers;
  await expect(requireWorkspacePath("/agents/operation-diagnosis", other.merchant.id))
    .rejects.toMatchObject({ digest: expect.stringContaining("404") });
  expect((await detail(request(directoryPath, admin), denied)).status).toBe(200);
  expect((await detail(request(directoryPath, admin), route(foreign.merchant.id))).status).toBe(404);
});

it("评价回复从门店列表、偏好、创建、任务编号到草稿编辑全程按任务所属店校验", async () => {
  const local = createShop(owner, { name: "甲店", category: "restaurant" }).merchant.id;
  const other = createShop(owner, { name: "乙店", category: "restaurant" }).merchant.id;
  const data = { shopId: other, mode: "rehearsal", scenario: { text: "模拟的反馈", score: 1 } };
  const prior = createB2Task(owner, data);
  const cookie = await employee([local], ["reviews.manage"]);
  const list = await workspace(request("/api/b2/workspace", cookie));
  expect(await list.json()).toMatchObject({ shops: [{ id: local }], tasks: [] });
  expect((await workspace(request("/api/b2/workspace?shop=" + other, cookie))).status).toBe(404);
  expect((await preferences(request("/api/b2/preferences", cookie, "PUT", {
    shopId: other, version: 0, voice: "", examples: [],
  }))).status).toBe(404);
  expect((await createTask(request("/api/b2/tasks", cookie, "POST", data))).status).toBe(404);
  const path = "/api/b2/tasks/" + prior.id + "?shop=" + local;
  expect((await task(request(path, cookie), route(prior.id))).status).toBe(404);
  const body = { action: "save_draft", revision: prior.revision, draft: "其他店员尝试更新" };
  expect((await edit(request(path, cookie, "PATCH", body), route(prior.id))).status).toBe(404);
  expect(getB2Task(owner, prior.id).revision).toBe(prior.revision);
});

it("经营诊断正在订阅时退出账号，原连接不得继续下发事件", async () => {
  const store = createShop(owner, { name: "甲店", category: "restaurant" }).merchant.id;
  const cookie = await employee([store], ["diagnosis.view"]);
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const events = new ReadableStream<Uint8Array>({
    /** 控制模拟事件的发送时刻，确定第二条在凭据撤销之后到达。 */
    start(controller): void { source = controller; },
  });
  const response = new Response(events, { headers: { "Content-Type": "text/event-stream" } });
  const reader = authorizedDiagnosisStream(request(directoryPath, cookie), store, response).body!.getReader();
  source.enqueue(new Uint8Array([1]));
  expect((await reader.read()).done).toBe(false);
  expect((await accountRequest("logout", {}, cookie)).status).toBe(200);
  source.enqueue(new Uint8Array([2]));
  expect((await reader.read()).done).toBe(true);
});

it("经营内容库过滤外部主体公开点位，直接提交外店卡号也会拒绝，顾客仍可从该点位进入", async () => {
  const local = createShop(owner, { name: "甲店", category: "restaurant" });
  const external = createShop("another", { name: "外店", category: "restaurant" });
  saveShop(owner, local.merchant.id, { ...local, status: "active", enabledApps: ["a2"] });
  saveShop("another", external.merchant.id, { ...external, status: "active", enabledApps: ["a2"] });
  const cardId = external.cards[0].cardId;
  const result = await projects(request(content, admin));
  const { cards } = await result.json() as { cards: { cardId: string }[] };
  expect(cards).toContainEqual(expect.objectContaining({ cardId: local.cards[0].cardId }));
  expect(cards).not.toContainEqual(expect.objectContaining({ cardId }));
  expect((await projects(request(content + "&cardId=" + cardId, admin))).status).toBe(404);
  expect((await projects(request("/api/a2/projects?cardId=" + cardId))).status).toBe(200);
  expect((await saveRecord(request("/api/a2/library?contentScope=merchant", admin, "POST", { cardId }))).status).toBe(404);
});

it("新增门店后原店员的全店内容权限即时失效，旧会话不能继续访问经营资料库", async () => {
  const id = createShop(owner, { name: "甲店", category: "restaurant" }).merchant.id;
  const cookie = await employee([id], ["content.manage"]);
  incoming = request("/agents/content-workspace", cookie).headers;
  expect((await projects(request(content, cookie))).status).toBe(200);
  expect((await requireWorkspacePath("/agents/content-workspace")).owner).toBe(owner);
  createShop(owner, { name: "乙店", category: "restaurant" });
  expect((await projects(request(content, cookie))).status).toBe(403);
  await expect(requireWorkspacePath("/agents/content-workspace")).rejects.toMatchObject({ digest: expect.stringContaining("404") });
  expect((await projects(request(content, admin))).status).toBe(200);
});
