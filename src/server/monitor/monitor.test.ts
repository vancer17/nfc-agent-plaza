// @vitest-environment node
/** 使用私有临时 SQLite 和回环 Unix 套接字验证实际 HTTP、配对与边缘协议边界。 */
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/monitor/[operation]/route";
import { accountRequest, setupAccount, testPassword } from "@/test/account";
import { upgradeInstallation, withAccounts } from "@/server/account/database";
import { createShop } from "@/server/shops/store";
import {
  bindMonitor,
  boundChannels,
  unbindMonitor,
  issueGrant,
  monitorConfig,
  redeem,
  revokeGrant,
  sessionFor,
  type MonitorConfig,
  type MonitorGrant,
} from "./access";

const origin = "https://monitor.example",
  version = "p1.2.0123456789abcdef";
const device = { id: "door", label: "门口", version, heatmap: true, online: true };
const frame = { channel: device.id, version, after: "" };
const overlay = { channel: device.id, version };
const tracks = { ...overlay, control: "a".repeat(32), stream: "578001fc-af99-42aa-a9dc-62bd85fc0259" };
let dir: string, config: MonitorConfig, scope: MonitorGrant, shop: string, server: Server;
let includeDevice = false;
let analysisExtra: Record<string, unknown> | null = null;

/** 构造当前机位有效观测的固定协议证据。 */
function measured(ids: number[]): Record<string, unknown> {
  return { analysisVersion: 2, tracking: { segment: "test:1", source: { num: "9", den: 5 },
    observations: ids.map(/** 每个测试编号对应一条强实测。 */ (id): { id: number; evidence: string } => ({ id, evidence: "strong" })) } };
}
let cookie = "",
  operations: string[],
  beforeReply: (() => void) | undefined;

/** 从服务端配置的路径回送最小目录、图像与缺测矩阵，包含一台不在浏览器授权范围的设备。 */
async function startBridge(): Promise<Server> {
  const local = createServer(
    /** 每个测试请求使用独立的本地连接。 */
    (socket) => {
      socket.once(
        "data",
        /** 以真实协议验证操作名、缺帧和响应复核。 */
        (bytes) => {
          const input = JSON.parse(bytes.toString("utf8"));
          operations.push(input.op);
          beforeReply?.();
          if (input.op === "device") {
            expect(input.store).toBe(shop);
            expect(input.proof).toMatch(/^[a-f0-9]{64}$/);
            expect(input.action).toBe("pause");
            socket.end(JSON.stringify({ ok: true }) + "\n");
            return;
          }
          if (input.op === "ticket") {
            expect(input.store).toBe(shop);
            expect(input.proof).toMatch(/^[a-f0-9]{64}$/);
            expect(bytes.toString("utf8")).not.toContain(cookie.split("=")[1]);
            socket.end(JSON.stringify({ ok: true, ticket: "t".repeat(43) }) + "\n");
            return;
          }
          if (input.op === "overlay") {
            socket.end(JSON.stringify({ ok: true, overlay: { version, zones: [] } }) + "\n");
          } else if (input.op === "tracks") {
            expect(input.proof).toMatch(/^[a-f0-9]{64}$/);
            socket.end(JSON.stringify({ ok: true, mode: "rtc", stamp: 45, windowMs: 250, ageMs: 29,
              boxes: [], ...(analysisExtra ?? measured([])) }) + "\n");
          } else if (input.op.endsWith("list")) {
            socket.end(
              JSON.stringify({
                ok: true,
                channels: [includeDevice ? { ...device, device: {
                  state: "online", analysis: true, revision: "a".repeat(24), lastSeen: 1,
                } } : device, { ...device, id: "other", label: "其他设备" }],
              }) + "\n",
            );
          } else if (input.op === "heat") {
            socket.end(
              JSON.stringify({
                ok: true,
                heat: {
                  status: "missing",
                  width: 34,
                  height: 20,
                  start: 0,
                  end: 0,
                  coverage: 0,
                  values: [],
                  reference: null,
                  blocked: [],
                  exclude: [],
                },
              }) + "\n",
            );
          } else if (input.version !== version || input.after) {
            socket.end(JSON.stringify({ ok: false, reason: input.after ? "unchanged" : "changed" }) + "\n");
          } else {
            socket.write(
              JSON.stringify({ ok: true, cursor: "abc.12", ageMs: 10, width: 1280, height: 720, length: 4,
                boxes: input.op === "analysis" ? [[.1, .2, .5, .7, 17]] : undefined,
                ...(input.op === "analysis" ? analysisExtra ?? measured([17]) : {}) }) +
                "\n",
            );
            socket.end(Buffer.from([255, 216, 255, 217]));
          }
        },
      );
    },
  );
  local.listen(scope.socket);
  await once(local, "listening");
  return local;
}

beforeEach(
  /** 不读取开发机的门店、凭据或真实监控进程。 */
  async () => {
    dir = mkdtempSync(join(tmpdir(), "monitor-"));
    vi.stubEnv("MONITOR_ACCESS_DIR", dir);
    vi.stubEnv("MONITOR_ORIGIN", origin);
    vi.stubEnv("MONITOR_STREAM", "0");
    vi.stubEnv("SHOP_DATA_DIR", join(dir, "shops"));
    vi.stubEnv("DEMO_MERCHANT_OWNER", "local-operator");
    config = monitorConfig()!;
    shop = createShop("local-operator", { name: "单店回归", category: "restaurant" }).merchant.id;
    scope = {
      shop,
      edgeShop: "sample",
      gateway: "local",
      socket: join(dir, "preview.sock"),
      channels: [device.id],
      heat: false,
      manage: false,
    };
    cookie = "";
    includeDevice = false;
    analysisExtra = null;
    operations = [];
    beforeReply = undefined;
    server = await startBridge();
  },
);
afterEach(
  /** 测试结束后释放所有临时资源。 */
  async () => {
    vi.unstubAllEnvs();
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
  },
);

/** 走真实路由处理器，分别传入 JSON 与查询参数，所有响应都必须明确禁止缓存。 */
async function send(
  operation: string,
  fields: Record<string, unknown> = {},
  source = origin,
  terminal = "",
): Promise<Response> {
  const post = /pair|logout|labels|ticket|device|tracks/.test(operation);
  const url = new URL("/api/monitor/" + operation, origin);
  const input = { shop, ...fields };
  if (!post) for (const [key, value] of Object.entries(input)) url.searchParams.set(key, String(value));
  const request = new NextRequest(url, {
    method: post ? "POST" : "GET",
    headers: { host: url.host, origin: source, cookie, "Content-Type": "application/json",
      ...(terminal ? { "X-Preview-Session": terminal } : {}) },
    body: post ? JSON.stringify(input) : undefined,
  });
  const response = await (post ? POST : GET)(request, { params: Promise.resolve({ operation }) });
  expect(response.headers.get("cache-control")).toContain("no-store");
  return response;
}

/** 浏览器只保留站点专属 HttpOnly 凭据。 */
async function pair(grant: MonitorGrant = scope): Promise<ReturnType<typeof issueGrant>> {
  const issued = issueGrant(config, grant, 15);
  const response = await send(grant.install ? "install-pair" : "pair", { shop: grant.shop, code: issued.code });
  expect(response.status).toBe(204);
  const header = response.headers.get("set-cookie")!;
  expect(header).toMatch(/; Secure/);
  expect(header).toMatch(/; HttpOnly/);
  expect(header).toMatch(/SameSite=strict/i);
  cookie = header.split(";")[0];
  return issued;
}

it("无配对或伪造同源请求均不能获取画面，授权仅可兑换一次且受站点和单店限制" /** 校验私有目录、受信来源、兑换及撤权。 */, async () => {
  expect((await send("channels")).status).toBe(401);
  const { code, id } = await pair();
  expect((await send("pair", { code })).status).toBe(401);
  expect((await send("frame", frame, "https://other.example")).status).toBe(403);
  expect((await send("frame", { ...frame, shop: "other" })).status).toBe(401);
  expect((await send("frame", { ...frame, channel: "other" })).status).toBe(403);
  expect((await send("frame", { ...frame, socket: "ignored" })).status).toBe(400);
  expect((await send("labels", { devices: [] })).status).toBe(403);
  expect((await send("heat", { channel: "door", version, metric: "dwell", period: "5m" })).status).toBe(403);
  expect(operations).toEqual([]);
  const data = await (await send("channels")).json();
  expect((await send("analysis", frame)).status).toBe(403);
  expect((await send("overlay", overlay)).status).toBe(403);
  expect(data.channels).toEqual([{ ...device, group: "", heatmap: false }]);
  expect(data.canManage).toBe(false);
  expect(revokeGrant(config, id)).toBe(true);
  expect((await send("frame", frame)).status).toBe(401);
  chmodSync(dir, 0o755);
  expect(monitorConfig()).toBeNull();
  chmodSync(dir, 0o700);
  vi.stubEnv("MONITOR_ORIGIN", "http://monitor.example");
  expect(monitorConfig()).toBeNull();
});

it("仅已启用流的普通配对可在同源工作台换票", /** 确认票据只在复核完成后交付。 */ async () => {
  const { id } = await pair();
  expect((await send("ticket")).status).toBe(405);
  vi.stubEnv("MONITOR_STREAM", "1");
  expect((await send("install-ticket")).status).toBe(403);
  expect((await send("ticket", {}, "https://other.example")).status).toBe(403);
  expect((await send("ticket", { shop: "other" })).status).toBe(401);
  expect((await send("ticket", { proof: "ignored" })).status).toBe(400);
  expect((await (await send("channels")).json()).stream).toBe(true);
  expect(await (await send("ticket")).json()).toEqual({ ticket: "t".repeat(43) });
  beforeReply = () => {
    revokeGrant(config, id);
  };
  expect((await send("ticket")).status).toBe(401);
  expect(operations).toEqual(["list", "ticket", "ticket"]);
});

it("帧游标、版本和撤权在异步返回时仍然生效" /** 撤销正在传输的预览不返回任何图像字节。 */, async () => {
  const { id } = await pair();
  const response = await send("frame", frame);
  expect(response.headers.get("content-type")).toBe("image/jpeg");
  expect(response.headers.get("x-source-width")).toBe("1280");
  expect((await send("frame", { ...frame, after: response.headers.get("x-frame-cursor") })).status).toBe(204);
  expect((await send("frame", { ...frame, version: version.replace(".2.", ".1.") })).status).toBe(409);
  beforeReply = () => {
    revokeGrant(config, id);
  };
  expect((await send("frame", frame)).status).toBe(401);
});

it("设备管理仅允许提交可见目录，空热度、非法时段和注销各自有明确响应" /** 标签不能改变预览绑定与热度状态。 */, async () => {
  await pair({ ...scope, heat: true, manage: true });
  const row = { id: "door", label: "测试-01", group: "入口" };
  expect((await send("labels", { devices: [row, { ...row, id: "other" }] })).status).toBe(409);
  expect((await send("labels", { devices: [row] })).status).toBe(204);
  expect((await (await send("channels")).json()).channels).toEqual([{ ...device, ...row }]);
  const heat = { channel: device.id, version, metric: "dwell", period: "5m" };
  expect((await (await send("heat", heat)).json()).status).toBe("missing");
  for (const period of ["15m", "1h", "today", "1s"]) {
    expect((await send("heat", { ...heat, period })).status).toBe(400);
  }
  expect((await send("logout")).status).toBe(204);
  expect((await send("channels")).status).toBe(401);
});

it("换店后旧标签退出不影响新店，已撤销的令牌可重复退出",
  /** 两家店共用同一个浏览器凭据，分别模拟共享 Cookie 和已经发出的旧请求。 */
  async (): Promise<void> => {
    const other = createShop("local-operator", { name: "切换后的门店", category: "restaurant" }).merchant.id;
    await pair();
    const original = cookie;
    await pair({ ...scope, shop: other });
    const current = cookie;
    expect((await send("logout", { shop: undefined })).status).toBe(400);
    const conflict = await send("logout");
    expect(conflict.status).toBe(409);
    expect(conflict.headers.has("set-cookie")).toBe(false);
    expect(await conflict.text()).not.toContain(other);

    cookie = original;
    expect((await send("channels")).status).toBe(401);
    const delayed = await send("logout");
    expect(delayed.status).toBe(204);
    expect(delayed.headers.has("set-cookie")).toBe(false);

    cookie = current;
    expect((await send("channels", { shop: other })).status).toBe(200);
    const result = await send("logout", { shop: other });
    expect(result.status).toBe(204);
    expect(result.headers.get("set-cookie")).toMatch(/__Host-plazaMonitor=;/);
    expect((await send("channels", { shop: other })).status).toBe(401);
    expect((await send("logout", { shop: other })).status).toBe(204);
    cookie = "";
    expect((await send("logout")).status).toBe(204);
  });

it("异店令牌自然到期后退出不报会话冲突",
  /** 只有仍有效的异店凭据需要保护，失效请求不能覆盖浏览器中的新配对。 */
  async (): Promise<void> => {
    await pair();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
    try {
      const result = await send("logout", { shop: "other" });
      expect(result.status).toBe(204);
      expect(result.headers.has("set-cookie")).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

it("安装任务的退出仅注销安装凭据",
  /** 同一站点同时持有商家和安装凭据时，结束取景不撤销商家会话。 */
  async (): Promise<void> => {
    await pair();
    const merchant = cookie;
    await pair({ ...scope, install: true });
    cookie = merchant + "; " + cookie;
    const result = await send("install-logout");
    expect(result.status).toBe(204);
    expect(result.headers.get("set-cookie")).toMatch(/__Host-plazaInstaller=;/);
    expect((await send("install-channels")).status).toBe(401);
    expect((await send("channels")).status).toBe(200);
  });

it("配对码限次、限时且与现场任务隔离" /** 模拟过期，并确认即使手动替换 Cookie 名称也无法扩权。 */, async () => {
  const grant = { ...scope, install: true };
  const bad = issueGrant(config, grant, 15);
  expect(redeem(config, shop, bad.code)).toBeNull();
  for (let i = 0; i < 5; i++) expect(redeem(config, shop, bad.id + "." + "-".repeat(22), true)).toBeNull();
  expect(redeem(config, shop, bad.code, true)).toBeNull();
  const unused = issueGrant(config, scope, 15);
  await pair(grant);
  expect((await send("install-channels")).status).toBe(200);
  expect((await send("install-frame", frame)).status).toBe(200);
  expect((await send("install-heat")).status).toBe(403);
  cookie = cookie.replace("Installer", "Monitor");
  expect((await send("frame", frame)).status).toBe(403);
  expect(operations).toEqual(["install-list", "install-frame"]);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
  expect(sessionFor(config, cookie.split("=")[1], shop)).toBeNull();
  expect(redeem(config, shop, unused.code)).toBeNull();
});

const command = { channel: "door", version, revision: "a".repeat(24), action: "pause" };

it("旧管理配对无法操作设备", async () => {
  vi.stubEnv("MONITOR_STREAM", "1");
  await pair({ ...scope, manage: true });
  expect((await send("device", command)).status).toBe(403);
  expect(operations).toEqual([]);
});

it("设备操作只转发授权机位与合法指令，拒绝附带地址与错误接入码", async () => {
  vi.stubEnv("MONITOR_STREAM", "1");
  await pair({ ...scope, manage: true, operate: true });
  expect((await send("device", { ...command, channel: "other" })).status).toBe(403);
  expect((await send("device", { ...command, url: "untrusted" })).status).toBe(400);
  expect((await send("device", { ...command, action: "activate" })).status).toBe(400);
  expect((await send("device", command)).status).toBe(204);
  expect(operations).toEqual(["device"]);
});

it("本地账号自动授权并取本机通道交集，配对仅限独立安装任务",
  /** 未绑定、旧配对、错终端和解除绑定后都不能读取门店画面。 */
  async (): Promise<void> => {
    const legacy = await pair();
    const unused = issueGrant(config, scope, 5);
    const admin = await setupAccount(dir, origin);
    expect(redeem(config, shop, unused.code)).toBeNull();
    expect(sessionFor(config, cookie.split("=")[1], shop)).toBeNull();
    expect((await send("channels")).status).toBe(401);
    expect(boundChannels(shop)).toEqual([]);
    cookie = admin.cookie;
    expect((await send("channels")).status).toBe(403);
    expect((await send("pair", { code: legacy.code })).status).toBe(403);
    expect((await send("logout")).status).toBe(403);
    expect(/** 即使从终端调用旧签发器，也不再生成普通监控配对。 */ () => issueGrant(config, scope, 5)).toThrow();
    bindMonitor(config, scope);
    expect(boundChannels(shop)).toEqual(["door"]);
    expect((await send("channels", {}, origin, "other-terminal")).status).toBe(401);
    expect((await send("channels", {}, "https://other.example")).status).toBe(403);
    expect(operations).toEqual([]);
    const gate = await send("channels", {}, origin, admin.account.sessionId);
    expect(gate.headers.has("set-cookie")).toBe(false);
    expect(await gate.json()).toMatchObject({
      channels: [{ ...device, group: "", heatmap: false }], canEdit: false, canManage: false,
      canOverlay: true, canAnalyze: true,
    });
    expect((await send("frame", frame)).status).toBe(200);
    expect((await send("frame", { ...frame, channel: "other" })).status).toBe(403);
    expect((await send("heat", { channel: "door", version, metric: "dwell", period: "5m" })).status).toBe(403);
    expect((await send("labels", { devices: [] })).status).toBe(403);
    expect(await (await send("overlay", overlay)).json()).toEqual({ version, zones: [] });
    expect((await send("overlay", { ...overlay, channel: "other" })).status).toBe(403);
    expect((await send("analysis", frame)).headers.get("x-analysis-boxes")).toBe("[[0.1,0.2,0.5,0.7,17]]");
    expect((await send("analysis", { ...frame, after: "abc.12" })).status).toBe(204);
    expect((await send("analysis", { ...frame, channel: "other" })).status).toBe(403);
    expect((await send("tracks", tracks)).status).toBe(403);
    vi.stubEnv("MONITOR_STREAM", "1");
    expect(await (await send("tracks", tracks)).json()).toEqual({ mode: "rtc", ageMs: 29, windowMs: 250, stamp: 45, boxes: [], ...measured([]) });
    const evidence = { segment: "run:1", source: { num: "9", den: 5 }, observations: [{ id: 17, evidence: "weak" }] };
    analysisExtra = { analysisVersion: 2, tracking: evidence, boxes: [[.1, .2, .5, .7, 17]] };
    expect(await (await send("tracks", tracks)).json()).toMatchObject(analysisExtra);
    const observed = await send("analysis", frame);
    expect(observed.headers.get("x-analysis-version")).toBe("2");
    expect(JSON.parse(observed.headers.get("x-analysis-tracking")!)).toEqual(evidence);
    expect(observed.headers.get("x-analysis-occupancy")).toBeNull();
    analysisExtra = { analysisVersion: 2 };
    expect((await send("tracks", tracks)).status).toBe(503);
    expect((await send("analysis", frame)).status).toBe(503);
    analysisExtra = null;
    expect((await send("tracks", { ...tracks, proof: "override" })).status).toBe(400);
    beforeReply = /** 在返回帧之前撤销当前绑定。 */ (): void => { unbindMonitor(config, shop); };
    expect((await send("analysis", frame)).status).toBe(403);
    expect((await send("frame", frame)).status).toBe(403);
    expect((await send("channels")).status).toBe(403);
    beforeReply = undefined;
    cookie = "";
    expect((await send("install-pair", { code: "invalid", shop: "unknown" })).status).toBe(401);
    expect((await send("install-pair", { code: "invalid" })).status).toBe(401);
    await pair({ ...scope, install: true });
    expect((await (await send("install-channels")).json()).installShopName).toBe("单店回归");
    expect((await send("install-frame", frame)).status).toBe(200);
    expect((await send("install-analysis", frame)).status).toBe(403);
    expect((await send("install-overlay", overlay)).status).toBe(403);
    expect((await send("frame", frame)).status).toBe(401);
    expect((await send("install-ticket")).status).toBe(403);
  });

it("多门店独立保存预览范围，店员仅可访问所选通道和明确授予的操作",
  /** 真实账号管理、终端撤销、受控套接字和 SQLite 共同验证。 */
  async (): Promise<void> => {
    const admin = await setupAccount(dir, origin);
    const other = createShop(admin.account.owner, { name: "分店回归", category: "restaurant" }).merchant.id;
    bindMonitor(config, { ...scope, channels: ["door", "other"], heat: true, manage: true, operate: true });
    bindMonitor(config, { ...scope, shop: other });
    vi.stubEnv("MONITOR_STREAM", "1");
    cookie = admin.cookie;
    expect((await send("channels")).status).toBe(200);
    expect((await send("channels", { shop: other })).status).toBe(200);
    expect((await send("ticket")).status).toBe(200);
    expect(withAccounts(/** 不同标签切店时各自授权均有效。 */ (db) =>
      db.prepare("SELECT shop FROM monitor_previews WHERE session_id=?").all(admin.account.sessionId))).toHaveLength(2);
    const staff = {
      username: "counter", currentPassword: testPassword, role: "staff", enabled: true,
      permissions: ["monitor.view", "monitor.analysis.manage"], shopIds: [shop],
    };
    const saved = await accountRequest("save", { ...staff, password: testPassword }, admin.cookie);
    expect(saved.status).toBe(200);
    // 还原旧版范围结构，验证受限账号升级后仍然只允许已选摄像头。
    withAccounts(/** 模拟既有账号及活跃管理员终端。 */ (db): void => {
      db.exec(`DROP TABLE account_camera_limits;
        ALTER TABLE account_scopes ADD COLUMN channels TEXT NOT NULL DEFAULT '["door"]';
        ALTER TABLE account_sessions DROP COLUMN verified_at;`);
    });
    upgradeInstallation();
    upgradeInstallation();
    const login = await accountRequest("login", { username: staff.username, password: testPassword });
    expect(login.status).toBe(200);
    cookie = login.headers.get("set-cookie")!.split(";")[0];
    const { account } = await login.json();
    includeDevice = true;
    const result = await send("channels");
    const data = await result.json();
    expect(data).toMatchObject({
      channels: [{ id: "door", heatmap: false, device: { operate: true, actions: ["analyze", "pause"] } }],
      canAnalyze: false, canOverlay: true,
      canEdit: false, canManage: true, stream: true,
    });
    expect(JSON.stringify(data)).not.toContain(scope.socket);
    expect((await send("analysis", frame)).status).toBe(403);
    expect((await send("tracks", tracks)).status).toBe(403);
    expect((await send("ticket")).status).toBe(200);
    expect((await send("channels", { shop: other })).status).toBe(403);
    expect((await send("frame", { ...frame, channel: "other" })).status).toBe(403);
    expect((await send("heat", { channel: "door", version, metric: "dwell", period: "5m" })).status).toBe(403);
    expect((await send("labels", { devices: [] })).status).toBe(403);
    for (const action of ["remove", "disable", "enable", "reconnect", "activate"]) {
      expect((await send("device", {
        ...command, action, code: action === "activate" ? "a".repeat(24) : undefined,
      })).status).toBe(403);
    }
    expect((await send("device", { ...command, channel: "other" })).status).toBe(403);
    expect((await send("device", command)).status).toBe(204);
    expect(operations).toEqual(["list", "list", "ticket", "list", "ticket", "device"]);
    const dashboard = await (await accountRequest("dashboard", undefined, admin.cookie)).json();
    expect(dashboard.users).toContainEqual(expect.objectContaining({ username: staff.username, limitedCameras: true }));
    expect(dashboard.audit).toContainEqual(expect.objectContaining({
      actor: staff.username, kind: "暂停客流分析", target: shop + "/door",
    }));
    const edited = await accountRequest("save", { ...staff, id: account.userId, permissions: ["monitor.view"] }, admin.cookie);
    expect(edited.status).toBe(200);
    expect((await send("ticket")).status).toBe(401);
    expect((await send("frame", frame)).status).toBe(401);
    expect(withAccounts(/** 仅移除该员工终端派生的预览范围。 */ (db) =>
      db.prepare("SELECT session_id FROM monitor_previews WHERE session_id=?").get(account.sessionId))).toBeUndefined();
    const again = await accountRequest("login", { username: staff.username, password: testPassword });
    cookie = again.headers.get("set-cookie")!.split(";")[0];
    expect((await (await send("channels")).json()).channels).toMatchObject([{ id: "door" }]);
    expect((await accountRequest("logout", {}, cookie)).status).toBe(200);
    cookie = admin.cookie;
    expect((await send("ticket")).status).toBe(200);
    expect((await accountRequest("logout", {}, cookie)).status).toBe(200);
    expect((await send("channels")).status).toBe(401);
    expect(withAccounts(/** 无登录终端时无残留监控授权。 */ (db) =>
      db.prepare("SELECT session_id FROM monitor_previews").all())).toEqual([]);
  });

it("店员按店授权，动态继承店内新增通道，解绑后失效",
  /** 新账号在设备接入前即可配置监控功能，实际设备不超过网关当前准入集合。 */
  async (): Promise<void> => {
    const admin = await setupAccount(dir, origin);
    const other = createShop(admin.account.owner, { name: "第二家门店", category: "restaurant" }).merchant.id;
    const user = { username: "provision", password: testPassword };
    const saved = await accountRequest("save", {
      ...user, role: "staff", enabled: true, permissions: ["monitor.view"], shopIds: [shop],
    }, admin.cookie);
    expect(saved.status).toBe(200);
    const login = await accountRequest("login", user);
    cookie = login.headers.get("set-cookie")!.split(";")[0];
    expect((await send("channels")).status).toBe(403);
    bindMonitor(config, scope);
    expect((await (await send("channels")).json()).channels).toMatchObject([{ id: "door" }]);
    bindMonitor(config, { ...scope, channels: ["door", "other"], heat: true, manage: true, operate: true });
    bindMonitor(config, { ...scope, shop: other });
    expect(await (await send("channels")).json()).toMatchObject({
      channels: [{ id: "door", heatmap: false }, { id: "other", heatmap: false }], canManage: false, canEdit: false,
    });
    expect((await send("channels", { shop: other })).status).toBe(403);
    unbindMonitor(config, shop);
    expect((await send("channels")).status).toBe(403);
  });

it("工作台续租和多路 JPEG 不争抢写锁，终端撤销后在途票据不可交付",
  /** 模拟另一工作台操作持有保留写锁，避免将每次目录或图像请求都变成写事务。 */
  async (): Promise<void> => {
    vi.stubEnv("MONITOR_STREAM", "1");
    const admin = await setupAccount(dir, origin);
    bindMonitor(config, { ...scope, manage: true });
    cookie = admin.cookie;
    expect((await send("channels")).status).toBe(200);
    const lock = new DatabaseSync(config.database);
    try {
      lock.exec("BEGIN IMMEDIATE");
      expect((await send("channels")).status).toBe(200);
      expect((await send("frame", frame)).status).toBe(200);
    } finally {
      lock.close();
    }
    expect((await send("labels", { devices: [{ id: "door", label: "入口", group: "室内" }] })).status).toBe(204);
    expect((await (await send("channels")).json()).channels[0].label).toBe("入口");
    beforeReply = /** 模拟管理员在边缘端处理期间撤销此终端。 */ (): void => {
      withAccounts(/** 删除会话的事务同时删除关联的预览权限。 */ (db): void => {
        db.prepare("DELETE FROM account_sessions WHERE id=?").run(admin.account.sessionId);
      });
    };
    const result = await send("ticket");
    expect(result.status).toBe(401);
    expect(await result.text()).not.toContain("ticket");
    expect((await send("frame", frame)).status).toBe(401);
  });
