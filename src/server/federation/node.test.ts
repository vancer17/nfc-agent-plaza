// @vitest-environment node
/** 通过正式工作台账号库和真实 Unix 连接核查 HTTP 权限、错误边界及互联协议投影。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/federation/route";
import { systemSections, workspaceGroups } from "@/components/merchant-shell/navigation-items";
import { NOTICE, noticeVersion, observation } from "@/domain/federation";
import { digest, withAccounts } from "@/server/account/database";
import { bindMonitor, monitorConfig } from "@/server/monitor/access";
import { createShop } from "@/server/shops/store";
import { accountRequest, setupAccount, testPassword } from "@/test/account";

const origin = "https://federation.test";
let root: string;
let server: Server | undefined;

beforeEach(/** 账号库、经营库和 IPC 文件全部使用独立目录。 */ (): void => {
  root = mkdtempSync(join(tmpdir(), "plaza-federation-"));
  vi.stubEnv("SHOP_DATA_DIR", join(root, "shops"));
  vi.stubEnv("MERCHANT_FEDERATION_SOCKET", join(root, "unit.sock"));
});

afterEach(/** 同步回收 Unix 监听器后再移除家目录。 */ async (): Promise<void> => {
  if (server) await new Promise<void>(/** 待最后一条连接关闭。 */ (resolve): void => { server!.close(/** 完成清理。 */ (): void => resolve()); });
  server = undefined;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** 测试工作台到节点的序列化边界。配对、业务授权与 P1 读取由双节点浏览器测试覆盖。 */
async function respond(handler: (packet: Record<string, unknown>) => object): Promise<void> {
  server = createServer(/** 限定一次连接一行。 */ (socket): void => {
    let line = "";
    socket.on("data", /** 只将完整 JSON 交给断言。 */ (chunk): void => {
      line += chunk.toString("utf8");
      if (line.endsWith("\n")) socket.end(JSON.stringify(handler(JSON.parse(line))) + "\n");
    });
  });
  await new Promise<void>(/** 等待临时接口就绪。 */ (resolve): void => { server!.listen(join(root, "unit.sock"), resolve); });
}

/** 从受信站点发起真实路由请求，允许显式指定站点测试同源拒绝。 */
function post(cookie: string, body: object, source = origin): Promise<Response> {
  return POST(new Request(origin + "/api/federation", {
    method: "POST", headers: { cookie, origin: source, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

it("演示、未登录、异站及普通成员不能查看本机共享条件或使用互联",
  /** 使用真实的独立账号和店员 Cookie，不只检查菜单隐藏。 */
  async (): Promise<void> => {
    vi.stubEnv("MERCHANT_DEMO", "1");
    expect((await post("", { op: "status" })).status).toBe(404);
    expect((await post("", { op: "readiness", shopId: "demo" })).status).toBe(404);
    const { cookie, account } = await setupAccount(root, origin);
    expect((await post("", { op: "status" })).status).toBe(401);
    expect((await post(cookie, { op: "status" }, "https://untrusted.test")).status).toBe(403);
    const shop = createShop(account.owner, { name: "同名店", category: "restaurant" });
    const readiness = { op: "readiness", shopId: shop.merchant.id };
    expect((await post("", readiness)).status).toBe(401);
    expect((await post(cookie, readiness, "https://untrusted.test")).status).toBe(403);
    const staff = { username: "总部员工", password: testPassword, role: "staff", enabled: true,
      permissions: ["store.view", "store.manage", "monitor.view"],
      shopIds: [shop.merchant.id], currentPassword: testPassword };
    expect((await accountRequest("save", { ...staff, permissions: ["system.federation.manage"] }, cookie)).status).toBe(400);
    expect((await accountRequest("save", staff, cookie)).status).toBe(200);
    const login = await accountRequest("login", { username: staff.username, password: testPassword });
    const employee = login.headers.get("set-cookie")!.split(";")[0];
    expect((await post(employee, readiness)).status).toBe(403);
    for (const op of ["status", "list", "enable", "summary", "disable"])
      expect((await post(employee, { op })).status).toBe(403);
    for (const groups of [systemSections(account), workspaceGroups(account), workspaceGroups(), workspaceGroups({ ...account, role: "staff" })])
      expect(JSON.stringify(groups)).not.toMatch(/门店互联|服务管理|federation|tab=services/);
  },
);

it("互联启用后管理员才可按门店检查共享条件，节点不得返回来源明细",
  /** 关闭状态阻止目录访问。就绪检查仅在本机传递会话身份与门店编号。 */
  async (): Promise<void> => {
    const { cookie, account } = await setupAccount(root, origin);
    const shopId = createShop(account.owner, { name: "本店", category: "restaurant" }).merchant.id;
    const check = { op: "readiness", shopId };
    const commands: Record<string, unknown>[] = [];
    let result: object = { available: true };
    let enabled = false;
    await respond(/** 模拟禁止联网的本机节点，检查关闭时不依赖远端目录。 */ (packet): object => {
      commands.push(packet);
      if (packet.op === "status")
        return { enabled, revision: 0, acceptedVersion: enabled ? noticeVersion : null, acceptedAt: enabled ? 42 : null, node: null, problem: null };
      return result;
    });
    for (const invalid of [{ op: "readiness" }, { ...check, shopId: "" }, { ...check, owner: "other" },
      { ...check, actor: "other" }, { ...check, source: "manual" }])
      expect((await post(cookie, invalid)).status).toBe(400);
    expect(commands).toHaveLength(0);
    expect((await post(cookie, { op: "list" })).status).toBe(404);
    expect((await post(cookie, check)).status).toBe(404);
    expect(commands.map(/** 关闭时只核对本地状态。 */ (packet) => packet.op)).toEqual(["status", "status"]);
    commands.length = 0;
    enabled = true;
    const available = await post(cookie, check);
    expect(available.status).toBe(200);
    expect((await available.json()).data).toEqual({ available: true });
    const identity = { actor: account.userId, owner: account.owner };
    expect(commands).toEqual([{ op: "status", ...identity }, { ...check, ...identity }]);
    result = { available: false };
    const unavailable = await post(cookie, check);
    expect(unavailable.status).toBe(200);
    expect((await unavailable.json()).data).toEqual({ available: false });
    const binding = { shop: shopId, edgeShop: "store", gateway: "demo", socket: join(root, "monitor.sock"),
      channels: ["camera"], heat: false, manage: true };
    bindMonitor(monitorConfig()!, binding);
    expect((await (await post(cookie, check)).json()).data).toEqual({ available: false, monitor: true });
    const other = createShop("another-owner", { name: "本店", category: "restaurant" }).merchant.id;
    bindMonitor(monitorConfig()!, { ...binding, shop: other });
    expect((await (await post(cookie, { op: "readiness", shopId: other })).json()).data).toEqual({ available: false });
    result = { available: false, monitor: true };
    expect((await post(cookie, check)).status).toBe(502);
    result = { available: true, sources: ["private-source"] };
    const rejected = await post(cookie, check);
    expect(rejected.status).toBe(502);
    expect(await rejected.text()).not.toContain("private-source");
  },
);

it("签发邀请必须同时指定门店和来源，旧版告知不能授权新的邀请",
  /** 先校验来源与门店字段，再复核当前告知和管理员口令，节点只收到已确认的范围。 */
  async (): Promise<void> => {
    const { cookie, account } = await setupAccount(root, origin);
    const shopId = createShop(account.owner, { name: "授权店", category: "restaurant" }).merchant.id;
    const request = { op: "invite", key: randomUUID(), currentPassword: testPassword, source: "door" };
    const commands: Record<string, unknown>[] = [];
    let acceptedVersion = "obsolete";
    await respond(/** 在同一节点上依次模拟版本过期与重新确认后的邀请签发。 */ (packet): object => {
      commands.push(packet);
      if (packet.op === "status")
        return { enabled: true, revision: 1, acceptedVersion, acceptedAt: Date.now(), node: null, problem: null };
      return { link: "plaza://pair/v1#test.payload.signature", png: "iVBORw0KGgo=", expiresAt: Date.now() + 60000 };
    });
    for (const invalid of [request, { ...request, shopId: "" }, { ...request, shopId, source: "" },
      { ...request, shopId, owner: "other" }])
      expect((await post(cookie, invalid)).status).toBe(400);
    expect(commands).toHaveLength(0);
    const invite = { ...request, shopId };
    expect((await post(cookie, invite)).status).toBe(404);
    acceptedVersion = noticeVersion;
    expect((await post(cookie, { ...invite, currentPassword: "错误口令" })).status).toBe(403);
    expect((await post(cookie, invite)).status).toBe(200);
    const identity = { actor: account.userId, owner: account.owner };
    const status = { op: "status", ...identity };
    expect(commands).toEqual([status, status, status,
      { op: "invite", key: request.key, source: request.source, shopId, ...identity }]);
  },
);

it("正式管理员也须明确同意并复核密码，真实身份取自会话，密码不进入 IPC",
  /** 演练空门店的总部，防止伪造身份和跨版本条款。 */
  async (): Promise<void> => {
    const { cookie, account } = await setupAccount(root, origin);
    const commands: Record<string, unknown>[] = [];
    await respond(/** 仅应收到完成验证的启用及关闭状态查询。 */ (data): object => {
      commands.push(data);
      return { enabled: data.op === "enable", revision: 1, acceptedVersion: noticeVersion,
        acceptedAt: Date.now(), node: null, problem: null };
    });
    const enable = { op: "enable", key: randomUUID(), currentPassword: testPassword,
      digest: digest(NOTICE.join("\n")), accepted: true, revision: 0, version: noticeVersion };
    expect((await post(cookie, { ...enable, currentPassword: "不正确" })).status).toBe(403);
    expect((await post(cookie, { ...enable, digest: digest("过去版本") })).status).toBe(409);
    for (const invalid of [{ ...enable, version: "obsolete" }, { ...enable, accepted: false },
      { ...enable, actor: "other" }, { ...enable, key: "" },
      { op: "summary", id: "source", epoch: 1, start: 0 }, { op: "join", key: randomUUID(), link: "https://other.test" }])
      expect((await post(cookie, invalid)).status).toBe(400);
    expect(commands).toHaveLength(0);
    const response = await post(cookie, enable);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(commands).toEqual([{ op: "enable", actor: account.userId, owner: account.owner, key: enable.key,
      digest: enable.digest, revision: 0, version: noticeVersion }]);
    expect((await post(cookie, { op: "list" })).status).toBe(404);
    expect(commands.at(-1)?.op).toBe("status");
  },
);

it("自动读取不延长会话，并在异步 IPC 返回后复核终端撤销",
  /** 在已经发送目录请求后撤掉真实的 A2 账号会话。 */
  async (): Promise<void> => {
    const { cookie } = await setupAccount(root, origin);
    const seen = Date.now() - 120000;
    withAccounts(/** 模拟空闲两分钟。 */ (db): void => { db.prepare("UPDATE account_sessions SET seen=?").run(seen); });
    await respond(/** 目录结果到达前模拟管理员在其他终端撤权。 */ (data): object => {
      if (data.op === "list") {
        withAccounts(/** 会话撤销提交后不得交付。 */ (db): void => { db.exec("DELETE FROM account_sessions"); });
        return { node: "secret-node", sources: [], pending: null, relations: [] };
      }
      return { enabled: true, revision: 1, acceptedVersion: noticeVersion, acceptedAt: seen, node: null, problem: null };
    });
    expect((await post(cookie, { op: "status" })).ok).toBe(true);
    expect(withAccounts(/** 登录空闲计时必须保持原值。 */ (db) =>
      db.prepare("SELECT seen FROM account_sessions").get()?.seen)).toBe(seen);
    const response = await post(cookie, { op: "list" });
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("secret-node");
  },
);

it("缺测、完整零值和部分观测有独立契约，不允许把覆盖不足展示为完整",
  /** 验证 P1 的毫秒时长边界及目录外字段拒绝。 */
  (): void => {
    const summary = { start: 0, end: 300000, asOf: 305000, revision: 2, plannedMs: 300000, validMs: 300000, state: "complete", entries: 0 };
    /** 集中构造不同观测条件。 */
    function valid(input: object): boolean {
      return observation.safeParse({ leaseUntil: 315000, summary: { ...summary, ...input } }).success;
    }
    expect(valid({})).toBe(true);
    expect(valid({ validMs: 299800 })).toBe(false);
    expect(valid({ state: "partial", validMs: 299800 })).toBe(true);
    expect(valid({ state: "partial", validMs: 120000, plannedMs: 120000 })).toBe(true);
    expect(valid({ state: "missing", validMs: 0, entries: null })).toBe(true);
    expect(valid({ state: "missing", validMs: 0 })).toBe(false);
    expect(valid({ path: "/private" })).toBe(false);
  },
);
