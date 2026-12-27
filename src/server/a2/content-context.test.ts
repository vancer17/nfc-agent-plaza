/** 内容范围回归：经营数据跨会话共享，顾客任务关联与服务端有效期独立。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { GET as projectIndex } from "@/app/api/a2/projects/route";
import { GET as projectDetail } from "@/app/api/a2/projects/[id]/route";
import { GET as assetGet } from "@/app/api/a2/assets/[id]/route";
import { POST as saveProject } from "@/app/api/a2/library/route";
import { register, login } from "@/server/auth/accounts";
import { SESSION_COOKIE } from "@/server/merchant-context";
import { createShop, saveShop } from "@/server/shops/store";
import { identity } from "./http";
import { insertAsset, listLibrary, mediaPath, saveRecord } from "./library";

let directory: string;
let cardId: string;
const origin = "http://127.0.0.1";
const headers = new Headers({ host: "127.0.0.1", "x-plaza-local-peer": "1" });
const credentials = { username: "store-a", password: "test-only-secret" };
async function merchantCookie(username = credentials.username) {
  const account = await register(headers, { ...credentials, username, displayName: "经营者" });
  return SESSION_COOKIE + "=" + account.token;
}
const indexUrl = origin + "/api/a2/projects";
const request = (path: string, cookie?: string) => new Request(path.startsWith("http") ? path : origin + path, {
  headers: cookie ? { cookie } : {},
});
function visitor() {
  const session = identity(request(indexUrl), true);
  return { owner: session.owner, cookie: session.cookie!.split(";")[0] };
}
function work(owner: string, name: string, assetId = "noodle-beef") {
  return saveRecord(owner, { kind: "work", cardId, name, platform: "douyin", shots: [
    { id: "first", assetId, startFrame: 0, durationFrames: 30, text: "", fit: "cover", muted: true, replaceable: false },
  ] });
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "content-context-"));
  vi.stubEnv("SHOP_DATA_DIR", join(directory, "shops"));
  vi.stubEnv("A2_DATA_DIR", join(directory, "library"));
  vi.stubEnv("DEMO_MERCHANT_OWNER", "merchant-demo");
  vi.stubEnv("DEMO_CONTENT_OWNER", "legacy-demo-content");
  vi.stubEnv("ANONYMOUS_SESSION_TTL_HOURS", "24");
  const draft = createShop("merchant-demo", { name: "内容验收门店", category: "restaurant" });
  cardId = saveShop("merchant-demo", draft.merchant.id, {
    ...draft, status: "active", enabledApps: ["a2"], a2SamplePack: "noodle",
  }).cards[0].cardId;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("经营内容和匿名会话", () => {
  it("已登录同一账号的不同设备均能打开旧经营工程及媒体，返回URL保持经营范围", async () => {
    const merchantUrl = indexUrl + "?contentScope=merchant";
    const asset = insertAsset("legacy-demo-content", { id: "usr_shared", name: "门店图", kind: "image", frames: null, width: 90, height: 160, bytes: 8 });
    writeFileSync(mediaPath(asset.id, "image"), Buffer.from("testdata"));
    const record = work("legacy-demo-content", "旧经营工程", asset.id);
    const first = await merchantCookie();
    const second = SESSION_COOKIE + "=" + (await login(headers, credentials)).token;
    for (const cookie of [first, second + "; a2_device=" + "c".repeat(64)]) {
      const response = await projectIndex(request(merchantUrl, cookie));
      expect(response.status).toBe(200);
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect((await response.json()).projects.map((item: {id: string}) => item.id)).toEqual([record.id]);
    }
    const detail = await projectDetail(request(merchantUrl, first), { params: Promise.resolve({ id: record.id }) });
    const json = await detail.json();
    const mediaUrl = json.assets.find((item: {id: string}) => item.id === asset.id).url as string;
    expect(new URL(mediaUrl, origin).searchParams.get("contentScope")).toBe("merchant");
    const params = Promise.resolve({ id: asset.id });
    const media = await assetGet(request(mediaUrl, second), { params });
    expect(media.status).toBe(200);
    expect(await media.text()).toBe("testdata");
    const anonymous = visitor();
    expect((await projectIndex(request(merchantUrl, anonymous.cookie))).status).toBe(401);
    expect((await assetGet(request(mediaUrl), { params })).status).toBe(401);
    expect((await assetGet(request(mediaUrl, await merchantCookie("store-b")), { params })).status).toBe(404);
    const hidden = await assetGet(request("/api/a2/assets/" + asset.id, anonymous.cookie), { params: Promise.resolve({ id: asset.id }) });
    expect(hidden.status).toBe(404);
  });

  it("经营项目只列出所属门店，拒绝指定其他经营者的点位，顾客仍可使用公开点位", async () => {
    const draft = createShop("other", { name: "其他门店", category: "restaurant" });
    const foreign = saveShop("other", draft.merchant.id, {
      ...draft, status: "active", enabledApps: ["a2"], a2SamplePack: "noodle",
    }).cards[0].cardId;
    const url = indexUrl + "?contentScope=merchant";
    const cookie = await merchantCookie();
    const response = await projectIndex(request(url, cookie));
    expect((await response.json()).cards).toEqual([expect.objectContaining({ cardId })]);
    expect((await projectIndex(request(url + "&cardId=" + foreign, cookie))).status).toBe(404);
    const body = { kind: "work", cardId: foreign, name: "跨店工程", platform: "douyin", shots: [
      { id: "s", assetId: "noodle-beef", startFrame: 0, durationFrames: 30, text: "", fit: "cover", muted: true, replaceable: false },
    ] };
    const saved = await saveProject(new Request(origin + "/api/a2/library?contentScope=merchant", {
      method: "POST", headers: { cookie }, body: JSON.stringify(body),
    }));
    expect(saved.status).toBe(404);
    const customer = await projectIndex(request(indexUrl + "?cardId=" + foreign));
    expect(customer.status).toBe(200);
    expect(customer.headers.get("Set-Cookie")).toContain("a2_device=");
  });

  it("两次匿名会话的任务和素材不会串用，也不自动进入经营内容库", async () => {
    const first = visitor(), second = visitor();
    expect(first.owner).not.toBe(second.owner);
    const record = work(first.owner, "顾客本次作品");
    const own = await projectDetail(request(indexUrl, first.cookie), { params: Promise.resolve({ id: record.id }) });
    const foreign = await projectDetail(request(indexUrl, second.cookie), { params: Promise.resolve({ id: record.id }) });
    const merchant = await projectIndex(request(indexUrl + "?contentScope=merchant", await merchantCookie()));
    expect(own.status).toBe(200);
    expect(foreign.status).toBe(404);
    expect((await merchant.json()).projects).toEqual([]);
  });

  it("服务端会话过期后换发新凭据，保留原作品记录而不复活过期凭据", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const first = visitor();
    const record = work(first.owner, "有限期创作");
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000 + 1);
    expect(() => identity(request(indexUrl, first.cookie))).toThrow(/匿名会话已结束/);
    const renewed = identity(request(indexUrl, first.cookie), true);
    expect(renewed.owner).not.toBe(first.owner);
    expect(renewed.cookie).toContain("Max-Age=86400");
    expect(listLibrary(first.owner, cardId).works.map(item => item.id)).toContain(record.id);
    expect(() => identity(request(indexUrl, first.cookie))).toThrow();
  });

  it("未登记旧浏览器凭据不能继续访问已纳入经营范围的历史资料", async () => {
    const oldToken = "a".repeat(64);
    const oldOwner = createHash("sha256").update(oldToken).digest("hex");
    vi.stubEnv("DEMO_CONTENT_OWNER", oldOwner);
    const record = work(oldOwner, "原演示工程");
    expect(() => identity(request(indexUrl, "a2_device=" + oldToken))).toThrow();
    const rotated = identity(request(indexUrl, "a2_device=" + oldToken), true);
    expect(rotated.owner).not.toBe(oldOwner);
    expect(identity(request(indexUrl + "?contentScope=merchant", await merchantCookie())).owner).toBe(oldOwner);
    expect(listLibrary(oldOwner, cardId).works[0].id).toBe(record.id);
  });

  it("拒绝未知或重复范围，不允许请求自定owner", async () => {
    for (const query of ["contentScope=unknown", "contentScope=merchant&contentScope=customer"]) {
      expect((await projectIndex(request(indexUrl + "?" + query))).status).toBe(400);
    }
    expect(identity(request(indexUrl + "?contentScope=merchant&owner=foreign", await merchantCookie())).owner).toBe("legacy-demo-content");
  });
});
