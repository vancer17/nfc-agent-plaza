// @vitest-environment node
/**
 * 标定任务端到端授权与版本测试。通过本机签发命令、正式账号、真实 SQLite 和 Unix 套接字走完整请求。
 * 此处的测试监听器仅负责模拟边缘控制器的协议结果，几何及发布状态机在边缘集成测试中验证。
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/monitor/calibration/route";
import type { AccountIdentity } from "@/domain/account";
import { withAccounts } from "@/server/account/database";
import { bindMonitor, monitorConfig } from "@/server/monitor/access";
import { createShop } from "@/server/shops/store";
import { accountRequest, setupAccount, testPassword } from "@/test/account";

const origin = "https://calibration.test";
const geometry = { zones: [{ key: "lobby", polygon: [[0, 0], [1, 0], [0, 1]] }], exclude: [], heat_exclude: [], position_regions: [] };
const preview = { digest: "checked", changed: true, revision: 2, effectiveAt: 120000, warnings: [], channels: 2, sharedRisk: false };
const frame = { base: "plan", frameRef: "capture", version: "p1.1.abc", revision: 1, width: 848, height: 480,
  jpeg: "c2FtcGxl", geometry, rollback: null };
const change = { frameRef: frame.frameRef, base: frame.base, version: 1 };
const first = { ...change, op: "save", version: 0, geometry, names: { lobby: "等候区" } };
let root: string;
let server: Server | undefined;

beforeEach(/** 每次独立安装，禁止使用现网库或套接字。 */ (): void => {
  root = mkdtempSync(join(tmpdir(), "shop-calibration-"));
  vi.stubEnv("SHOP_DATA_DIR", join(root, "shops"));
  vi.stubEnv("MONITOR_CALIBRATION_SOCKET", join(root, "calibration.sock"));
});

afterEach(/** 只清理本次测试创建的私有目录。 */ async (): Promise<void> => {
  if (server) await new Promise<void>(/** 释放监听器。 */ (done): void => {
    server!.close(/** 不遗留连接。 */ (): void => done());
  });
  server = undefined;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** 登记两个实际可选的逻辑通道，不连接摄像头。 */
function bind(shop: string): void {
  bindMonitor(monitorConfig()!, {
    shop, edgeShop: "test", gateway: "demo", socket: join(root, "unused.sock"),
    channels: ["door", "hall"], heat: false, manage: false,
  });
}

/** 创建来源店和同名对照店，登记初始账号。 */
async function prepare(): Promise<{ cookie: string; account: AccountIdentity; shop: string; other: string }> {
  const { cookie, account } = await setupAccount(root, origin);
  const shop = createShop(account.owner, { name: "同名门店", category: "restaurant" }).merchant.id;
  const other = createShop(account.owner, { name: "同名门店", category: "restaurant" }).merchant.id;
  bind(shop);
  bind(other);
  return { cookie, account, shop, other };
}

/** 从当前隔离站点创建店员，仍由真实账号策略完成成员授权。 */
async function employee(cookie: string, shop: string): Promise<string> {
  const username = "试点标定员";
  const result = await accountRequest("save", {
    username, role: "staff", enabled: true, permissions: ["monitor.view"], shopIds: [shop],
    password: testPassword, currentPassword: testPassword,
  }, cookie);
  expect(result.ok).toBe(true);
  const login = await accountRequest("login", { username, password: testPassword });
  return login.headers.get("set-cookie")!.split(";")[0];
}

/** CLI 子进程使用同一隔离目录，检查 Node 原生加载与终端交接结果。 */
function issue(shop: string, ...flags: string[]): string {
  const result = spawnSync(process.execPath, ["scripts/calibration-access.mjs", "issue",
    "--shop", shop, "--channel", "door", ...flags], { encoding: "utf8", env: process.env });
  if (result.status !== 0) return "";
  const task = result.stdout.split(" ")[1].split("\n")[0];
  expect(result.stdout).toContain(origin + "/ops/camera-tasks/" + shop + "/calibration/" + task);
  expect(task).toMatch(/^[a-f0-9]{32}$/);
  return task;
}

/** 标定操作与正式工作台使用同一个受信来源和 Cookie。 */
function post(cookie: string, body: object, headers: Record<string, string> = {}): Promise<Response> {
  return POST(new Request(origin + "/api/monitor/calibration", {
    method: "POST", headers: { cookie, origin, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  }));
}

/** 使用真实短连接检查提交的字段，外部程序没有修改工作台授权的权限。 */
async function edge(reply: (message: Record<string, unknown>) => object): Promise<void> {
  server = createServer(/** 每次测试请求一条完整命令。 */ (socket): void => {
    let line = "";
    socket.on("data", /** 只处理已完成的命令。 */ (chunk): void => {
      line += chunk.toString("utf8");
      if (line.endsWith("\n")) socket.end(JSON.stringify(reply(JSON.parse(line))) + "\n");
    });
  });
  await new Promise<void>(/** 套接字可用后才允许浏览器发送请求。 */ (ready): void => {
    server!.listen(join(root, "calibration.sock"), ready);
  });
}

it("管理员与安装码都不默认获得标定权限，门店、历史通道限制和换绑即时生效",
  /** 同名店、跨主体绑定和角色越权都不授予新能力。 */
  async (): Promise<void> => {
    const { shop, other, cookie } = await prepare();
    const staff = await employee(cookie, shop);
    const list = { op: "list", shop };
    expect((await (await post(cookie, list)).json()).data).toEqual([]);
    expect((await post("__Host-plazaInstall=temporary", list)).status).toBe(401);
    expect((await post(cookie, list, { origin: "https://elsewhere.test" })).status).toBe(403);
    expect((await post(cookie, list, { "X-Preview-Session": "stale" })).status).toBe(401);
    const foreign = createShop("other", { name: "同名门店", category: "restaurant" }).merchant.id;
    bind(foreign);
    expect(issue(foreign, "--founder")).toBe("");
    expect(issue(shop, "--user", "试点标定员", "--publish")).toBe("");
    expect(issue(other, "--user", "试点标定员", "--maintenance")).toBe("");
    const task = issue(shop, "--user", "试点标定员", "--maintenance");
    expect(task).not.toBe("");
    const target = { op: "status", shop, task };
    expect((await post(cookie, target)).status).toBe(403);
    expect((await post(staff, { ...target, shop: other })).status).toBe(403);
    const before = await post(staff, target);
    expect(before.headers.get("cache-control")).toContain("no-store");
    expect((await before.json()).data).toMatchObject({ task, maintenance: true, canEdit: true, canPublish: false });
    withAccounts(/** 模拟历史账号只允许另一机位，不能由标定授权扩大。 */ (db): void => {
      db.prepare("INSERT INTO account_camera_limits SELECT id,?,? FROM account_users WHERE role='staff'")
        .run(shop, JSON.stringify(["hall"]));
    });
    expect((await post(staff, target)).status).toBe(403);
    expect(issue(shop, "--user", "试点标定员")).toBe("");
    const admin = issue(shop, "--founder", "--publish");
    expect((await post(cookie, { ...target, task: admin })).ok).toBe(true);
    bind(shop);
    expect((await post(cookie, { ...target, task: admin })).status).toBe(403);
  },
);

it("草稿并发写入只接受一版，预检需绑定当前草稿，编辑与发布在两端独立核验",
  /** 保持任务和审批在同一行，检查错误口令、发布幂等性和终态后可继续编辑。 */
  async (): Promise<void> => {
    const { cookie, account, shop } = await prepare();
    const staff = await employee(cookie, shop);
    const task = issue(shop, "--user", "试点标定员", "--publisher", account.userId);
    expect(task).not.toBe("");
    const target = { shop, task };
    const packets: Record<string, unknown>[] = [];
    let state = "queued";
    await edge(/** 受理后的作业先等待，再由测试显式确认生效。 */ (packet): object => {
      packets.push(packet);
      if (packet.op === "validate") return preview;
      if (packet.op === "check") return { valid: true };
      return { id: packet.key, state, revision: 2, effectiveAt: 120000, message: "已受理" };
    });
    const save = { ...target, ...first };
    expect((await post(staff, { ...save, geometry: { ...geometry, fps: 12 } })).status).toBe(400);
    expect((await post(cookie, save)).status).toBe(403);
    const raced = await Promise.all([post(staff, save), post(staff, save)]);
    expect(raced.map(/** 仅核对成功与冲突。 */ (r): number => r.status).sort()).toEqual([200, 409]);
    const validate = { ...target, ...change, op: "validate" };
    expect((await post(staff, { ...validate, base: "stale" })).status).toBe(409);
    expect((await (await post(cookie, validate)).json()).data).toEqual(preview);
    const submit = { ...validate, op: "submit", digest: preview.digest };
    const publish = { ...submit, op: "publish", key: randomUUID(), currentPassword: testPassword };
    expect((await post(cookie, publish)).status).toBe(409);
    expect((await post(staff, { ...submit, digest: "forged" })).status).toBe(409);
    expect((await (await post(staff, submit)).json()).data).toMatchObject({ submitted: true, version: 1 });
    expect((await post(staff, publish)).status).toBe(403);
    expect((await post(cookie, { ...publish, currentPassword: "incorrect" })).status).toBe(403);
    expect((await post(cookie, publish)).ok).toBe(true);
    expect((await post(cookie, publish)).ok).toBe(true);
    expect((await post(cookie, { ...publish, key: randomUUID() })).status).toBe(409);
    expect((await post(staff, { ...save, version: 1 })).status).toBe(409);
    const sent = packets.filter(/** 不因重试重复发起发布。 */ (p): boolean => p.op === "publish");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ session: account.sessionId, version: 1, task, key: publish.key });
    expect(JSON.stringify(packets)).not.toContain(testPassword);
    const watch = { ...target, op: "watch", source: { key: publish.key } };
    expect((await post(cookie, { ...watch, source: { key: randomUUID() } })).status).toBe(409);
    expect((await post(cookie, { ...watch, source: { key: publish.key, frameRef: frame.frameRef } })).status).toBe(400);
    expect((await post(cookie, watch, { "X-Preview-Session": "stale" })).status).toBe(401);
    const stages = await post(cookie, watch);
    expect(stages.headers.get("content-type")).toContain("application/x-ndjson");
    expect(stages.headers.get("cache-control")).toContain("no-store");
    expect(JSON.parse(await stages.text()).data).toMatchObject({ id: publish.key, state: "queued" });
    state = "active";
    const status = await post(cookie, { ...target, op: "status" });
    expect((await status.json()).data).toMatchObject({
      canEdit: false, canPublish: true, draft: { submitted: false }, job: { state: "active" },
    });
    expect((await post(cookie, { ...publish, key: randomUUID() })).status).toBe(409);
    expect((await post(cookie, publish)).ok).toBe(true);
    const edited = await post(staff, { ...save, version: 1 });
    expect((await edited.json()).data).toMatchObject({ version: 2, submitted: false, names: first.names });
  },
);

it("取帧回执途中撤销即丢弃图像，过期任务只能由本机为同一人重新签发",
  /** 不依赖前端隐藏，直接覆盖 HTTP 交付前的撤权窗口。 */
  async (): Promise<void> => {
    const { shop, cookie, account } = await prepare();
    const task = issue(shop, "--user", account.userId, "--publish");
    expect(task).not.toBe("");
    await edge(/** 由独立 CLI 在真实往返期间撤掉当前授权。 */ (packet): object => {
      if (packet.op === "check") return { valid: true };
      const result = spawnSync(process.execPath, ["scripts/calibration-access.mjs", "revoke", task], { env: process.env });
      expect(result.status).toBe(0);
      return frame;
    });
    expect((await post(cookie, { ...first, shop, task })).ok).toBe(true);
    const denied = await post(cookie, { op: "frame", shop, task });
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(frame.jpeg);
    const next = issue(shop, "--founder", "--resume", task);
    expect(next).not.toBe("");
    const renewed = await post(cookie, { op: "status", shop, task: next });
    expect((await renewed.json()).data).toMatchObject({ canPublish: false, draft: { submitted: false, geometry } });
    withAccounts(/** 任务到期不注销正式账号，也不能继续打开原草稿。 */ (db): void => {
      db.prepare("UPDATE calibration_tasks SET expires=0 WHERE id=?").run(next);
    });
    expect((await post(cookie, { op: "status", shop, task: next })).status).toBe(403);
  },
);

it("明确拒绝立即解锁，超时后不能覆盖或重复发出未核实的发布",
  /** 响应丢失时必须看到边缘确认的未入队结果，不能依靠超时推定失败。 */
  async (): Promise<void> => {
    const { shop, cookie } = await prepare();
    const task = issue(shop, "--founder", "--publish");
    expect(task).not.toBe("");
    const target = { task, shop };
    let rejected = 409;
    await edge(/** 正常完成核准前的所有步骤，再模拟队列拒绝或暂时离线。 */ (packet): object => {
      if (packet.op === "check") return { valid: true };
      if (packet.op === "validate") return preview;
      return { status: rejected, error: "未得到授权回执" };
    });
    expect((await post(cookie, { ...first, ...target })).ok).toBe(true);
    const submit = { ...change, ...target, op: "submit", digest: preview.digest };
    expect((await post(cookie, submit)).ok).toBe(true);
    const publish = { ...submit, op: "publish", currentPassword: testPassword, key: randomUUID() };
    expect((await post(cookie, publish)).status).toBe(409);
    const status = { ...target, op: "status" };
    expect((await (await post(cookie, status)).json()).data.job).toBeNull();
    rejected = 503;
    expect((await post(cookie, publish)).status).toBe(503);
    const edit = { ...first, ...target, version: 1 };
    expect((await post(cookie, edit)).status).toBe(409);
    rejected = 404;
    expect((await post(cookie, status)).status).toBe(503);
    withAccounts(/** 经过预留等待期，但仍须核对边缘端。 */ (db): void => {
      db.prepare("UPDATE calibration_tasks SET job_at=job_at-31000 WHERE id=?").run(task);
    });
    rejected = 503;
    expect((await post(cookie, status)).status).toBe(503);
    expect((await post(cookie, edit)).status).toBe(409);
    rejected = 404;
    expect((await (await post(cookie, status)).json()).data.job).toBeNull();
    expect((await post(cookie, edit)).ok).toBe(true);
  },
);

it("定格响应返回前终端被撤销，不得向旧页面交付帧和授权信息",
  /** 即使使用者仍拥有授权，注销后的同一请求也不能继续访问。 */
  async (): Promise<void> => {
    const { shop, cookie, account } = await prepare();
    const task = issue(shop, "--founder");
    expect(task).not.toBe("");
    await edge(/** 在请求和回执之间删除对应终端。 */ (): object => {
      withAccounts(/** 删除真实登录会话。 */ (db): void => {
        db.prepare("DELETE FROM account_sessions WHERE id=?").run(account.sessionId);
      });
      return frame;
    });
    const denied = await post(cookie, { op: "frame", shop, task });
    expect(denied.status).toBe(401);
    expect(await denied.text()).not.toContain(frame.jpeg);
    expect((await post(cookie, { op: "list", shop })).status).toBe(401);
  },
);

it("标定流在交付前撤权时仅发失效错误，不能泄露有效定格通知",
  /** 用独立签发命令在异步交付窗口撤销权限，检查 Web 层的逐次授权。 */
  async (): Promise<void> => {
    const { shop, cookie } = await prepare();
    const task = issue(shop, "--founder");
    await edge(/** 先撤销，再使原连接送达一条旧的有效性快照。 */ (packet): object => {
      expect(packet).toMatchObject({ task, op: "watch", frameRef: frame.frameRef });
      const result = spawnSync(process.execPath, ["scripts/calibration-access.mjs", "revoke", task], { env: process.env });
      expect(result.status).toBe(0);
      return { valid: true };
    });
    const reply = await post(cookie, { op: "watch", shop, task, source: { frameRef: frame.frameRef } });
    const line = JSON.parse(await reply.text());
    expect(line.status).toBe(403);
    expect(line).not.toHaveProperty("data");
  });
