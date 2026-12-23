/** 门店标定试算接口集测。仅模拟分析进程，保留真实监控鉴权、机位绑定和规则版本事务。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as unlock } from "@/app/api/merchant/monitor-session/route";
import { POST } from "@/app/api/merchant/shops/[id]/monitor/cameras/[cameraId]/analysis/route";
import type { AnalysisFrame } from "@/domain/monitor-analysis";
import type { MonitorRule, RuleSnapshot } from "@/domain/monitor-rules";
import { createShop } from "@/server/shops/store";
import { requestAnalysis } from "./analysis";
import { mediaPath } from "./config";
import { saveMonitorConfig } from "./repository";
import { publishRules, readRules, saveRuleDraft } from "./rules";

vi.mock("@/server/monitor/analysis", () => ({ requestAnalysis: vi.fn() }));

const analyze = vi.mocked(requestAnalysis);
const owner = "analysis-owner";
const site = "http://site.test";
const accessKey = "a".repeat(48);
const doorAddress = "rtsp://camera.test/door";
const camera = { id: "one", sourceId: "door", group: "前场", name: "正门", enabled: true };
const rule: MonitorRule = {
  width: 1280, height: 720, zones: [],
  line: { a: { x: 0, y: 0.5 }, b: { x: 1, y: 0.5 }, reverse: false },
};
const reference = { mode: "reference" };
const stats = { entered: 0, exited: 0, zones: [], people: [] };
let directory: string;
let shopId: string;
let cookie: string;

/** 仅构造进程输出字段，不使用摄像头或真实图片。 */
function frame(applied: AnalysisFrame["applied"] = null): AnalysisFrame {
  return {
    width: rule.width, height: rule.height, image: "/9j/2Q==", session: "b".repeat(32),
    sequence: 1, at: Date.now(), tracks: [], applied, stats: null,
  };
}

/** 使用虚构的源地址，撤销时仍保留其他有效源以便检查单机位权限。 */
function setSources(main: string | null = doorAddress, key: string = accessKey): void {
  const sources = [{ shopId, id: "area", label: "大厅", main: "rtsp://camera.test/area" }];
  if (main) sources.push({ shopId, id: "door", label: "入口", main });
  writeFileSync(join(directory, "monitor", "config.json"), JSON.stringify({ accessKey: key, sources }), { mode: 0o600 });
}

/** 用真实规则事务发布下一版，亦可模拟试算等待期间另一位用户更新规则。 */
function publish(version: number, draft: MonitorRule): RuleSnapshot {
  const binding = { owner, shopId, cameraId: camera.id, sourceId: camera.sourceId };
  const saved = saveRuleDraft(binding, version, draft);
  return publishRules(binding, saved.version);
}

/** 走真实 HTTP 入参和监控会话校验，允许按用例覆盖头部。 */
function call(body: unknown, headers: Record<string, string> = {}, cameraId = camera.id): Promise<Response> {
  const request = new Request(`${site}/api/merchant/shops/${shopId}/monitor/cameras/${cameraId}/analysis`, {
    method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", origin: site, cookie, ...headers },
  });
  return POST(request, { params: Promise.resolve({ id: shopId, cameraId }) });
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "monitor-analysis-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  shopId = createShop(owner, { name: "试算门店", category: "restaurant" }).merchant.id;
  mkdirSync(join(directory, "monitor"), { mode: 0o700 });
  setSources();
  saveMonitorConfig(owner, shopId, { version: 0, cameras: [camera], layout: 1, order: [camera.id] });
  const session = await unlock(new Request(site + "/api/merchant/monitor-session", {
    method: "POST", headers: { origin: site, "content-type": "application/json" }, body: JSON.stringify({ accessKey }),
  }));
  expect(session.status).toBe(200);
  cookie = session.headers.get("set-cookie")?.split(";")[0] ?? "";
  expect(cookie).toBeTruthy();
});

afterEach(() => {
  analyze.mockReset();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it("鉴权失败、跨店、机位不存在、源撤销或停用时均不请求分析进程", async () => {
  const unauthorized = await call(reference, { cookie: "" });
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get("Cache-Control")).toBe("private, no-store");
  expect((await call(reference, { origin: "https://outside.test" })).status).toBe(403);
  expect((await call(reference, {}, "unknown")).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "other-owner");
  expect((await call(reference)).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  setSources(null);
  expect((await call(reference)).status).toBe(404);
  setSources();
  saveMonitorConfig(owner, shopId, { version: 1, cameras: [{ ...camera, enabled: false }], layout: 1, order: [camera.id] });
  expect((await call(reference)).status).toBe(404);
  expect(analyze).not.toHaveBeenCalled();
});

it("拒绝上传地址、伪造路径、试算标识、非法规则或发布状态，拒绝不存在的发布版", async () => {
  const trial = { mode: "trial", rule, trialId: "preview" };
  for (const input of [
    { ...reference, url: "rtsp://camera.test/custom" }, { ...reference, path: "other/door/main" },
    { mode: "live", after: { session: "old", sequence: -1 } },
    { mode: "live", after: { session: "rtsp://camera.test", sequence: 0 } },
    { mode: "live", after: { session: "old", sequence: 4, path: "other/door/main" } },
    { ...trial, trialId: "rtsp://camera.test" }, { ...trial, rule: { ...rule, width: -1 } },
    { ...trial, published: { version: 6, rule } }, { mode: "published", rule, version: 7 },
  ]) {
    const response = await call(input);
    expect(response.status).toBe(422);
    expect(await response.text()).not.toContain("rtsp://");
  }
  expect((await call({ mode: "published", version: 7 })).status).toBe(409);
  const { version } = publish(0, rule);
  expect((await call({ mode: "published", version: version + 1 })).status).toBe(409);
  expect(analyze).not.toHaveBeenCalled();
});

it("视频墙沿用监控鉴权和已绑定的主码流，仅向进程转发上一帧位置", async () => {
  const sample = frame();
  const live = { mode: "live", after: { session: sample.session, sequence: 0 } };
  expect((await call(live, { cookie: "" })).status).toBe(401);
  expect(analyze).not.toHaveBeenCalled();
  analyze.mockResolvedValueOnce(sample);
  const response = await call(live);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(sample);
  expect(analyze).toHaveBeenCalledWith({
    ...live, path: mediaPath(shopId, camera.sourceId, "main"), cameraId: camera.id, published: null,
  }, expect.anything());
});

it("参考帧与试算仅向进程提供主码流内部路径，未保存试算不会覆盖草稿或发布版", async () => {
  const path = mediaPath(shopId, camera.sourceId, "main");
  const sample = frame();
  analyze.mockResolvedValueOnce(sample);
  const response = await call(reference);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await response.json()).toEqual(sample);
  expect(analyze).toHaveBeenNthCalledWith(1, { ...reference, path, cameraId: camera.id, published: null }, expect.anything());

  const saved = publish(0, rule);
  const trial = { mode: "trial", trialId: "edit-1", rule: { ...rule, line: { ...rule.line, reverse: true } } };
  const result = { ...frame(), stats };
  analyze.mockResolvedValueOnce(result);
  const preview = await call(trial);
  expect(preview.status).toBe(200);
  expect(await preview.json()).toEqual(result);
  expect(analyze).toHaveBeenNthCalledWith(2, { ...trial, path, cameraId: camera.id, published: saved.published }, expect.anything());
  expect(readRules(owner, shopId, camera.id, camera.sourceId)).toEqual(saved);

  const applied = { version: saved.version, at: Date.now() };
  analyze.mockResolvedValueOnce({ ...frame(applied), stats });
  expect((await call(trial)).status).toBe(200);
  expect(readRules(owner, shopId, camera.id, camera.sourceId)).toEqual({ ...saved, active: { ...applied, rule } });
});

it("只有进程确认当前发布版本才更新生效时间，先前版本在重新发布后不能再请求", async () => {
  const saved = publish(0, rule);
  const input = { mode: "published", version: saved.version };
  const at = Date.now();
  analyze.mockResolvedValueOnce({ ...frame({ version: saved.version + 1, at }), stats });
  expect((await call(input)).status).toBe(409);
  expect(readRules(owner, shopId, camera.id, camera.sourceId)).toEqual(saved);
  const result = { ...frame({ version: saved.version, at }), stats };
  analyze.mockResolvedValueOnce(result);
  const response = await call(input);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(result);
  const active = { version: saved.version, rule, at };
  expect(readRules(owner, shopId, camera.id, camera.sourceId)).toEqual({ ...saved, active });
  const next = publish(saved.version, { ...rule, height: 1080 });
  expect((await call(input)).status).toBe(409);
  expect(analyze).toHaveBeenCalledTimes(2);
  expect(readRules(owner, shopId, camera.id, camera.sourceId)).toEqual({ ...next, active });
});

it("尚未确认或画幅不同的帧不能让发布版本生效", async () => {
  const saved = publish(0, rule);
  const input = { mode: "published", version: saved.version };
  analyze.mockResolvedValueOnce(frame());
  expect((await call(input)).status).toBe(503);
  analyze.mockResolvedValueOnce({ ...frame({ version: saved.version, at: Date.now() }), width: 1920, stats });
  expect((await call(input)).status).toBe(422);
  expect(readRules(owner, shopId, camera.id, camera.sourceId)).toEqual(saved);
});

it("进程等待期间停用机位时禁止向浏览器返回已取得的参考帧", async () => {
  const sample = frame();
  analyze.mockImplementationOnce(async () => {
    saveMonitorConfig(owner, shopId, { version: 1, cameras: [{ ...camera, enabled: false }], layout: 1, order: [camera.id] });
    return sample;
  });
  const response = await call(reference);
  expect(response.status).toBe(404);
  expect(await response.text()).not.toContain(sample.image);
});

it.each([
  { change: "撤销授权源", main: null, key: accessKey, status: 404 },
  { change: "更改同名源主码流地址", main: "rtsp://camera.test/replacement", key: accessKey, status: 404 },
  { change: "轮换监控访问码", main: doorAddress, key: "c".repeat(48), status: 401 },
])("进程等待期间$change，禁止返回已取得的帧或写入生效确认", async ({ main, key, status }) => {
  const saved = publish(0, rule);
  const sample = { ...frame({ version: saved.version, at: Date.now() }), stats };
  analyze.mockImplementationOnce(async () => {
    setSources(main, key);
    return sample;
  });
  const response = await call({ mode: "published", version: saved.version });
  expect(response.status).toBe(status);
  expect(await response.text()).not.toContain(sample.image);
  expect(readRules(owner, shopId, camera.id, camera.sourceId)).toEqual(saved);
});

it("进程等待期间发布新规则时，不可让旧帧确认生效", async () => {
  const { version } = publish(0, rule);
  analyze.mockImplementationOnce(async () => {
    publish(version, { ...rule, height: 1080 });
    return { ...frame({ version, at: Date.now() }), stats };
  });
  const response = await call({ mode: "published", version });
  expect(response.status).toBe(409);
  expect(readRules(owner, shopId, camera.id, camera.sourceId)).toMatchObject({ version: version + 2, active: null });
});
