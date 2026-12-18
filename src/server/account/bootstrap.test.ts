// @vitest-environment node
/** 链接兑换、重发与首次注册，通过真实安装脚本、同站请求及临时 SQLite 验证。 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/account/bootstrap/route";
import { accountRequest, testPassword } from "@/test/account";
import { prepareInstallation, withAccounts } from "./database";

const origin = "https://install.test";
const profile = { username: "owner", password: testPassword };
let root: string;

beforeEach(/** 每轮操作由全新的安装实例提供引导授权。 */ (): void => {
  root = mkdtempSync(join(tmpdir(), "account-link-"));
  vi.stubEnv("MERCHANT_ACCESS_DIR", root);
  vi.stubEnv("MERCHANT_ORIGIN", origin);
});
afterEach(/** 清理临时安装记录。 */ (): void => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** 浏览器兑换请求使用受信来源，片段中的码仅通过受限请求体传递。 */
function redeem(code: string, source = origin): Promise<Response> {
  return POST(new Request(origin + "/api/account/bootstrap", {
    method: "POST", headers: { origin: source, "content-type": "application/json" }, body: JSON.stringify({ code }),
  }));
}

/** 提取安装授权，同一浏览器可跨刷新使用。 */
function temporary(response: Response): string {
  return response.headers.get("set-cookie")!.split(";")[0];
}

/** 经由状态接口检查服务端是否仍接受当前浏览器完成建号。 */
async function ready(cookie: string): Promise<boolean> {
  const result = await accountRequest("status", undefined, cookie);
  expect(result.status).toBe(200);
  return (await result.json()).setupReady;
}

it("只有兑换成功的浏览器可免输安装码，首次注册后不能重用或替代恢复",
  /** 两次兑换并发争用同一凭据，未绑定的浏览器不得仅凭已安装状态接管。 */ async (): Promise<void> => {
    const code = prepareInstallation();
    expect((await redeem(code, "https://external.test")).status).toBe(403);
    const attempts = await Promise.all([redeem(code), redeem(code)]);
    expect(attempts.map(/** 并发结果应当恰有一次成功。 */ (r): number => r.status).sort()).toEqual([200, 403]);
    const success = attempts.find(/** 仅成功请求包含临时凭据。 */ (r): boolean => r.ok)!;
    expect(await success.json()).toEqual({ ok: true });
    expect(success.headers.get("cache-control")).toContain("no-store");
    expect(success.headers.get("set-cookie")).toMatch(/^__Host-plazaAccountSetup=.+Secure.+HttpOnly.+SameSite=strict/i);
    const cookie = temporary(success);
    expect(await ready(cookie)).toBe(true);
    expect(await ready("")).toBe(false);
    expect(await ready(cookie + "; " + cookie)).toBe(false);
    expect((await accountRequest("dashboard", undefined, cookie)).status).toBe(401);
    expect((await accountRequest("setup", profile)).status).toBe(403);
    expect((await accountRequest("setup", { ...profile, code })).status).toBe(403);
    const response = await accountRequest("setup", profile, cookie);
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toMatch(/__Host-plazaAccountSetup=;.*Max-Age=0/);
    expect((await response.json()).recoveryCode).toMatch(/^[\w-]{32}$/);
    expect(await ready(cookie)).toBe(false);
    expect((await accountRequest("setup", profile, cookie)).status).toBe(403);
    expect((await accountRequest("recover", profile, cookie)).status).toBe(400);
    expect((await redeem(code)).status).toBe(403);
  },
);

it("重发立即废弃旧授权，兑换不延长原安装期限，过期后仍能重新签发并走备用输入",
  /** 直接推进持久化的截止时间，不等待实际计时器。 */ async (): Promise<void> => {
    const first = temporary(await redeem(prepareInstallation()));
    const next = prepareInstallation();
    expect(await ready(first)).toBe(false);
    withAccounts(/** 模拟即将过期的申请。 */ (db): void => {
      db.prepare("UPDATE account_bootstrap SET expires=?").run(Date.now() + 10000);
    });
    const response = await redeem(next);
    expect(response.headers.get("set-cookie")).toMatch(/Max-Age=(?:[1-9]|10);/);
    const second = temporary(response);
    expect(await ready(second)).toBe(true);
    withAccounts(/** 模拟服务端截止时间已到但浏览器尚未清理 Cookie。 */ (db): void => {
      db.exec("UPDATE account_bootstrap SET expires=0");
    });
    expect(await ready(second)).toBe(false);
    expect((await accountRequest("setup", profile, second)).status).toBe(403);
    expect((await accountRequest("setup", { ...profile, code: prepareInstallation() }, second)).status).toBe(200);
  },
);

it("安装工具仅将初始化凭据放入链接片段，升级不重开首次设置",
  /** 以真实 CLI 运行两次，覆盖升级入口和已有站点拒绝重新签发的行为。 */ async (): Promise<void> => {
    const command = "scripts/account-setup.mjs";
    const install = spawnSync(process.execPath, [command], { encoding: "utf8" });
    expect(install.status).toBe(0);
    const [line, backup] = install.stdout.trim().split("\n");
    const url = new URL(line.split(" ").at(-1)!);
    expect(url.origin + url.pathname + url.search).toBe(origin + "/login");
    expect(url.hash).toBe("#setup=" + backup.split(" ").at(-1));
    const cookie = temporary(await redeem(url.hash.slice("#setup=".length)));
    expect((await accountRequest("setup", profile, cookie)).status).toBe(200);
    const upgrade = spawnSync(process.execPath, [command, "--upgrade"], { encoding: "utf8" });
    expect(upgrade.status).toBe(0);
    expect(upgrade.stdout).not.toContain("#setup=");
    expect(spawnSync(process.execPath, [command]).status).toBe(1);
    expect((await accountRequest("login", profile)).status).toBe(200);
  },
);
