// @vitest-environment node
/** 本地经营账户集成测试。使用私有临时库、真实口令散列与跨请求会话。 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/account/[action]/route";
import { createShop } from "@/server/shops/store";
import { accountRequest, setupAccount, testPassword } from "@/test/account";
import type { AccountDashboard, AccountIdentity, AccountUser } from "@/domain/account";
import { digest, localAccounts, prepareInstallation, upgradeInstallation, withAccounts } from "./database";
import { requireAccount } from "./session";

const origin = "https://account.test";
let root: string;

beforeEach(/** 每个用例使用独立账号库和历史资料。 */ (): void => {
  root = mkdtempSync(join(tmpdir(), "local-identity-"));
  vi.stubEnv("SHOP_DATA_DIR", join(root, "shops"));
  vi.stubEnv("MERCHANT_ORIGIN", origin);
  vi.stubEnv("MERCHANT_ACCESS_DIR", root);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "original-owner");
  vi.stubEnv("DEMO_CONTENT_OWNER", "original-library");
});

afterEach(/** 关闭临时凭据的全部入口。 */ (): void => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** 前端展示与越权测试读取相同的管理接口。 */
async function overview(cookie: string): Promise<AccountDashboard> {
  const response = await accountRequest("dashboard", undefined, cookie);
  expect(response.status).toBe(200);
  return response.json();
}

/** 提取本次签发的浏览器会话，用于模拟独立终端。 */
function credential(response: Response): string {
  return response.headers.get("set-cookie")!.split(";")[0];
}

/** 同一用户可登录多个终端，切换账户时提交旧的浏览器凭据。 */
async function enter(username = "owner", cookie = ""): Promise<string> {
  const response = await accountRequest("login", { username, password: testPassword, trusted: true }, cookie);
  expect(response.status).toBe(200);
  expect(response.headers.get("set-cookie")).toContain("Max-Age=2592000");
  return credential(response);
}

/** 只读店员授权。 */
function staff(shop: string): Omit<AccountUser, "id"> & { password: string; currentPassword: string } {
  return { username: "员工001", password: testPassword, currentPassword: testPassword, role: "staff",
    enabled: true, permissions: ["store.view"], shopIds: [shop] };
}

it("首次安装只能兑换一次，保留历史归属，禁止明文落库、抢占和外站请求",
  /** 两个浏览器并发使用同一凭据。 */ async (): Promise<void> => {
    const store = createShop("original-owner", { name: "已有门店", category: "restaurant" });
    const data = { username: "owner", password: testPassword, code: prepareInstallation() };
    const response = await POST(new Request(origin + "/api/account/setup", {
      method: "POST", headers: { origin: "https://wrong.test", "content-type": "application/json" }, body: JSON.stringify(data),
    }), { params: Promise.resolve({ action: "setup" }) });
    expect(response.status).toBe(403);
    const results = await Promise.all([accountRequest("setup", data), accountRequest("setup", data)]);
    expect(results.map(/** 只允许一个安装成功。 */ (r): number => r.status).sort()).toEqual([200, 403]);
    const loggedIn = results.find(/** 读取唯一成功结果。 */ (r): boolean => r.ok)!;
    const raw = credential(loggedIn);
    const payload = await loggedIn.json();
    expect(requireAccount(new Headers({ host: "account.test", cookie: raw })))
      .toMatchObject({ owner: "original-owner", contentOwner: "original-library", role: "admin" });
    for (const profile of [payload.account, (await overview(raw)).account,
      (await (await accountRequest("status", undefined, raw)).json()).account]) {
      expect(profile).toMatchObject({ role: "admin", username: "owner" });
      for (const key of ["owner", "contentOwner", "cameraScopes"]) expect(profile).not.toHaveProperty(key);
    }
    expect(loggedIn.headers.get("set-cookie")).toMatch(/^__Host-plazaAccount=.+Secure.+HttpOnly/i);
    expect(loggedIn.headers.get("cache-control")).toContain("no-store");
    expect((await overview(raw)).shops[0].id).toBe(store.merchant.id);
    expect(prepareInstallation).toThrow();
    const file = readFileSync(join(root, "monitor.sqlite"));
    for (const value of [testPassword, data.code, raw.split("=")[1], payload.recoveryCode])
      expect(file.includes(value)).toBe(false);
    expect((await accountRequest("dashboard", undefined, raw + "; " + raw)).status).toBe(401);
    vi.stubEnv("MERCHANT_DEMO", "1");
    vi.stubEnv("MERCHANT_ACCESS_DIR", "");
    expect(localAccounts()).toBe(true);
    expect(/** 残缺配置不能获得其他人的经营范围。 */ (): AccountIdentity =>
      requireAccount(new Headers({ host: "account.test", cookie: raw }))).toThrow();
  },
);

it("引导码轮换与过期后拒绝接管，页面请求头代理按同站身份验证",
  /** 模拟重发和超时，同时复核 Next 服务端只读 Headers 代理。 */ async (): Promise<void> => {
    const data = { username: "owner", password: testPassword };
    const old = prepareInstallation();
    const next = prepareInstallation();
    expect((await accountRequest("setup", { ...data, code: old })).status).toBe(403);
    withAccounts(/** 强制引导凭证到期。 */ (db): void => { db.exec("UPDATE account_bootstrap SET expires=0"); });
    expect((await accountRequest("setup", { ...data, code: next })).status).toBe(403);
    const { cookie, account } = await setupAccount(root, origin);
    const headers = Object.assign(new Headers({ host: "account.test", cookie }), { headers: {} });
    expect(requireAccount(headers)).toEqual(account);
    headers.set("host", "elsewhere.test");
    expect(/** 主机头不能被另一入口替换。 */ (): AccountIdentity => requireAccount(headers)).toThrow();
  },
);

it("授权、禁用、删号与终端下线立刻生效，保护首位管理员",
  /** 同店两个身份和两台终端不能继承权限。 */ async (): Promise<void> => {
    const { cookie, account } = await setupAccount(root, origin);
    const id = createShop(account.owner, { name: "门店", category: "restaurant" }).merchant.id;
    const data = staff(id);
    /** 通过实际账号接口提交管理员授权。 */
    const save = async (value: object): Promise<number> => (await accountRequest("save", { ...data, ...value }, cookie)).status;
    expect(await save({ shopIds: ["other"] })).toBe(400);
    expect(await save({ permissions: ["system.user.manage"] })).toBe(400);
    expect(await save({ permissions: ["monitor.view"], cameraScopes: { [id]: ["unregistered"] } })).toBe(400);
    expect(await save({ currentPassword: "incorrect" })).toBe(403);
    expect(await save({})).toBe(200);
    expect(await save({ username: "OWNER" })).toBe(409);
    const one = await enter(data.username);
    const two = await enter(data.username);
    const view = await overview(one);
    expect(view.users).toEqual([]);
    expect(view.shops).toEqual([]);
    expect(view.audit).toEqual([]);
    expect(view.sessions).toHaveLength(2);
    expect((await accountRequest("revoke", { id: account.sessionId }, one)).status).toBe(404);
    expect((await accountRequest("save", data, one)).status).toBe(403);
    expect((await accountRequest("revoke", { id: view.account.sessionId }, cookie)).status).toBe(200);
    expect((await accountRequest("dashboard", undefined, one)).status).toBe(401);
    expect((await overview(two)).account.username).toBe(data.username);
    expect(await save({ id: view.account.userId, enabled: false })).toBe(200);
    expect((await accountRequest("dashboard", undefined, two)).status).toBe(401);
    expect((await accountRequest("login", { username: data.username, password: testPassword })).status).toBe(401);
    expect(await save({ id: view.account.userId })).toBe(200);
    const third = await enter(data.username);
    const del = { currentPassword: testPassword, id: view.account.userId };
    expect((await accountRequest("delete", { ...del, id: account.userId }, cookie)).status).toBe(403);
    expect((await accountRequest("delete", del, cookie)).status).toBe(200);
    expect((await accountRequest("dashboard", undefined, third)).status).toBe(401);
    expect((await overview(cookie)).audit[0].kind).toBe("删除用户");
  },
);

it("升级时区分旧版空名单的明确拒绝与未授权占位",
  /** 旧监控店员始终被限制，首次获准监控的普通店员可以按店查看。 */ async (): Promise<void> => {
    const { cookie, account } = await setupAccount(root, origin);
    const shop = createShop(account.owner, { name: "权限回归", category: "restaurant" }).merchant.id;
    const clerk = staff(shop);
    const viewer = { ...clerk, username: "限制员工", permissions: ["monitor.view"] };
    for (const user of [clerk, viewer])
      expect((await accountRequest("save", user, cookie)).status).toBe(200);
    withAccounts(/** 旧库对两类账号都存储空数组。 */ (db): void => {
      db.exec(`DROP TABLE account_camera_limits;
        ALTER TABLE account_scopes ADD COLUMN channels TEXT NOT NULL DEFAULT '[]';`);
    });
    upgradeInstallation();
    const dashboard = await overview(cookie);
    for (const user of dashboard.users) {
      if (user.role !== "staff") continue;
      const limited = user.username === viewer.username;
      expect(user.limitedCameras).toBe(limited);
      const data = { ...viewer, username: user.username, id: user.id, password: undefined };
      expect((await accountRequest("save", data, cookie)).status).toBe(200);
      const login = await enter(user.username);
      const identity = requireAccount(new Headers({ host: "account.test", cookie: login }));
      expect(identity.cameraScopes[shop]).toEqual(limited ? [] : null);
    }
  },
);

it("五分钟复核只绑定当前终端，敏感授权逐次校验，停用不受过期复核阻挡",
  /** 登录、续登、确认密码及实际变更分别验证，主动缩权不依赖摄像头在线状态。 */
  async (): Promise<void> => {
    const { cookie, account } = await setupAccount(root, origin);
    const first = createShop(account.owner, { name: "一店", category: "restaurant" }).merchant.id;
    const second = createShop(account.owner, { name: "二店", category: "restaurant" }).merchant.id;
    const other = await enter();
    const data = { ...staff(first), currentPassword: undefined };
    const initial = await accountRequest("save", data, cookie);
    expect(initial.status).toBe(200);
    const id = (await overview(cookie)).users.find(/** 目标仅为本次新建的店员。 */ (u): boolean => u.username === data.username)!.id;
    const edit = { ...data, id, password: undefined };
    const view = { ...edit, permissions: ["monitor.view"] };
    const manage = { ...edit, permissions: ["monitor.view", "monitor.device.operate"] };
    /** 身份状态轮询与页面活动均不能刷新该字段。 */
    function expire(): void {
      withAccounts(/** 人为推进到五分钟临界点。 */ (db): void => {
        db.prepare("UPDATE account_sessions SET verified_at=?,seen=?").run(Date.now() - 300_000, Date.now() - 61_000);
      });
    }
    expire();
    requireAccount(new Headers({ host: "account.test", cookie }));
    expect((await accountRequest("save", { ...data, username: "other-user" }, cookie)).status).toBe(428);
    expect((await accountRequest("save", view, cookie)).status).toBe(428);
    expect((await accountRequest("save", { ...view, currentPassword: "incorrect" }, cookie)).status).toBe(403);
    expect((await accountRequest("save", view, cookie)).status).toBe(428);
    expect((await accountRequest("save", { ...view, currentPassword: testPassword }, cookie)).status).toBe(200);
    const expanded = { ...view, shopIds: [first, second] };
    expect((await accountRequest("save", expanded, other)).status).toBe(428);
    expect((await accountRequest("save", expanded, cookie)).status).toBe(200);
    for (const change of [manage, { ...edit, role: "admin", shopIds: [], permissions: [] },
      { ...edit, password: testPassword }, { ...edit, permissions: ["monitor.view", "monitor.device.remove"] },
      { ...edit, permissions: ["monitor.view", "monitor.analysis.manage"] }])
      expect((await accountRequest("save", change, cookie)).status).toBe(428);
    expect((await accountRequest("delete", { id }, cookie)).status).toBe(428);
    expect((await accountRequest("save", { ...manage, currentPassword: testPassword }, cookie)).status).toBe(200);
    expect((await accountRequest("save", { ...manage, shopIds: [first, second] }, cookie)).status).toBe(428);
    expire();
    expect((await accountRequest("save", { ...manage, enabled: false }, cookie)).status).toBe(200);
    expect((await accountRequest("save", manage, cookie)).status).toBe(428);
    expect((await accountRequest("save", { ...manage, currentPassword: testPassword }, cookie)).status).toBe(200);
  });

it("恢复码轮换，切换身份、主动退出及改密后旧会话不能继续访问",
  /** 模拟离线恢复和多终端下线。 */ async (): Promise<void> => {
    const { cookie, recoveryCode } = await setupAccount(root, origin);
    const replacement = await enter("owner", cookie);
    expect((await accountRequest("dashboard", undefined, cookie)).status).toBe(401);
    const other = await enter();
    const data = { username: "owner", password: "new-strong-secret", code: recoveryCode };
    const recovered = await accountRequest("recover", data);
    expect(recovered.status).toBe(200);
    expect((await recovered.json()).recoveryCode).not.toBe(recoveryCode);
    expect((await accountRequest("recover", data)).status).toBe(403);
    for (const old of [other, replacement]) expect((await accountRequest("dashboard", undefined, old)).status).toBe(401);
    const active = credential(recovered);
    expect((await accountRequest("password", { currentPassword: data.password, password: testPassword }, active)).status).toBe(200);
    expect((await accountRequest("dashboard", undefined, active)).status).toBe(401);
    const last = await enter();
    expect((await accountRequest("logout", {}, last)).status).toBe(200);
    expect((await accountRequest("dashboard", undefined, last)).status).toBe(401);
  },
);

it("身份轮询不延长权限，业务访问遵守绝对期限，口令失败受限",
  /** 将真实持久会话推进到边界，不需要等待数日。 */ async (): Promise<void> => {
    const { cookie } = await setupAccount(root, origin);
    const now = Date.now();
    const key = digest(cookie.split("=")[1]);
    withAccounts(/** 模拟即将过期的登录。 */ (db): void => {
      db.prepare("UPDATE account_sessions SET seen=?,expires=?,absolute=? WHERE token=?").run(now - 61000, now + 5000, now + 9000, key);
    });
    expect((await (await accountRequest("status", undefined, cookie)).json()).account.expiresAt).toBe(now + 5000);
    expect(requireAccount(new Headers({ host: "account.test", cookie })).expiresAt).toBe(now + 9000);
    withAccounts(/** 设置空闲到期和绝对到期分别测试。 */ (db): void => {
      db.prepare("UPDATE account_sessions SET absolute=? WHERE token=?").run(now - 1, key);
    });
    expect((await accountRequest("dashboard", undefined, cookie)).status).toBe(401);
    withAccounts(/** 绝对期限未到，空闲超时仍须重新登录。 */ (db): void => {
      db.prepare("UPDATE account_sessions SET absolute=?,expires=? WHERE token=?").run(now + 60000, now - 1, key);
    });
    expect((await accountRequest("dashboard", undefined, cookie)).status).toBe(401);
    for (let i = 0; i < 8; i++)
      expect((await accountRequest("login", { username: "owner", password: "bad" })).status).toBe(401);
    expect((await accountRequest("login", { username: "owner", password: testPassword })).status).toBe(429);
  },
);
