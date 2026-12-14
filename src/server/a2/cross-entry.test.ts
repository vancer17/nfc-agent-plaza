/** 同一匿名会话在本店 NFC 与独立主页之间恢复创作，原始归属保持不变。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ShopConfig } from "@/domain/shops";
import { createShop, getShopByCard, saveShop } from "@/server/shops/store";
import { getShopStorefrontEntry } from "@/server/shops/customer-entry";
import { identity } from "./http";
import { insertAsset, listLibrary, saveRecord, withLibrary } from "./library";
import { createGeneration, getGeneration, listGenerations, withGenerationLibrary } from "./generation-store";
import { listProjects, projectContext } from "@/server/c1/projects";
import { isNativeRecord, loadEditor } from "./editor-project";
import { GET as getLibrary, POST as putLibrary } from "@/app/api/a2/library/route";
import { GET as getProject } from "@/app/api/a2/projects/[id]/route";
import { GET as getJob, POST as approveJob } from "@/app/api/a2/generations/[id]/route";
vi.mock("./generation-worker", () => ({ startGenerationWorker: vi.fn() }));

let directory: string, shop: ShopConfig, other: ShopConfig;
function published(name: string) {
  const draft = createShop("operator", { name, category: "restaurant" });
  return saveShop("operator", draft.merchant.id, { ...draft, status: "active", enabledApps: ["a2"], a2SamplePack: "noodle" });
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "a2-cross-entry-"));
  vi.stubEnv("SHOP_DATA_DIR", join(directory, "shops"));
  vi.stubEnv("A2_DATA_DIR", join(directory, "library"));
  shop = published("南门店"); other = published("北门店");
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); });
function session() {
  const auth = identity(new Request("http://site.test/api/a2/library"), true);
  return { owner: auth.owner, cookie: auth.cookie!.split(";")[0] };
}
function input(cardId: string, name = "原作品") {
  return { cardId, name, kind: "work", platform: "douyin", shots: [{ id: "s1", assetId: "noodle-beef",
    startFrame: 0, durationFrames: 30, text: "", fit: "cover", muted: true, replaceable: false }] };
}
function request(path: string, cookie: string, value?: unknown) {
  return new Request("http://site.test" + path, { method: value === undefined ? "GET" : "POST",
    headers: { cookie, origin: "http://site.test", "Content-Type": "application/json" },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
}
function generation(owner: string) {
  insertAsset(owner, { id: "usr_photo", kind: "image", name: "个人照片", frames: null, width: 90, height: 160, bytes: 10 });
  return createGeneration(owner, { cardId: shop.cards[0].cardId, requestId: randomUUID(), intent: "回顾到店体验",
    mode: "review", customerAssetIds: ["usr_photo"], merchantPhotoIds: [] });
}

it("同 cookie 从线上入口列出、读取并连续保存旧点位作品，原 ID/card 及版本保持", async () => {
  const user = session(), online = getShopStorefrontEntry(shop.merchant.id)!.card.cardId;
  const record = saveRecord(user.owner, input(shop.cards[0].cardId));
  const listing = await getLibrary(request("/api/a2/library?cardId=" + online, user.cookie));
  expect(listing.status).toBe(200);
  expect((await listing.json()).works).toEqual([expect.objectContaining({ id: record.id, cardId: record.cardId, canUpdateFromEntry: true })]);
  expect(listProjects(user.owner, online).projects.map(item => item.id)).toEqual([record.id]);
  const context = await getProject(request("/api/a2/projects/" + record.id + "?cardId=" + online, user.cookie), { params: Promise.resolve({ id: record.id }) });
  expect(context.status).toBe(200);
  expect(await context.json()).toMatchObject({ cardId: online, record: { id: record.id, cardId: record.cardId } });
  for (let version = 1; version <= 2; version++) {
    const saved = await putLibrary(request("/api/a2/library", user.cookie, { ...input(online, "编辑后" + version), id: record.id, version }));
    expect(saved.status).toBe(200);
    expect((await saved.json()).record).toMatchObject({ id: record.id, cardId: record.cardId, version: version + 1, canUpdateFromEntry: true });
  }
  expect(listLibrary(user.owner, record.cardId).works).toHaveLength(1);
  expect(withLibrary(db => db.prepare("SELECT card,version FROM records WHERE id=?").get(record.id)))
    .toEqual({ card: record.cardId, version: 3 });
});

it("同店旧来源点位移除后仍能从线上入口恢复，门店暂停则停止读取与更新", () => {
  const user = session(), online = getShopStorefrontEntry(shop.merchant.id)!.card.cardId;
  const record = saveRecord(user.owner, input(shop.cards[0].cardId));
  const job = generation(user.owner);
  const changed = saveShop("operator", shop.merchant.id, { ...shop,
    cards: [{ ...shop.cards[0], pointId: randomUUID(), cardId: "", pointLabel: "新前台" }] });
  expect(getShopByCard(record.cardId)).toBeNull();
  expect(listLibrary(user.owner, online).works[0].id).toBe(record.id);
  expect(listProjects(user.owner, online).projects[0].id).toBe(record.id);
  expect(projectContext(user.owner, record.id, online)).toMatchObject({ cardId: online, record: { cardId: record.cardId } });
  const saved = saveRecord(user.owner, { ...input(online), id: record.id, version: record.version });
  expect(saved.cardId).toBe(record.cardId);
  expect(listGenerations(user.owner, online).map(row => row.id)).toEqual([job.id]);
  expect(getGeneration(user.owner, job.id, online).cardId).toBe(job.cardId);
  expect(isNativeRecord(user.owner, record.id, online)).toBe(false);
  saveShop("operator", shop.merchant.id, { ...changed, status: "paused" });
  expect(() => listLibrary(user.owner, online)).toThrow(/未开放/);
  expect(() => saveRecord(user.owner, { ...input(online), id: record.id, version: saved.version })).toThrow(/未开放/);
  expect(() => getGeneration(user.owner, job.id, online)).toThrow(/未开放/);
});

it("跨门店及跨匿名凭证不能列出、打开或更新他店作品，个人母版保留跨店另存规则", async () => {
  const user = session(), stranger = session();
  const own = getShopStorefrontEntry(shop.merchant.id)!.card.cardId;
  const foreign = getShopStorefrontEntry(other.merchant.id)!.card.cardId;
  const record = saveRecord(user.owner, input(shop.cards[0].cardId));
  const template = saveRecord(user.owner, { ...input(shop.cards[0].cardId), kind: "template" });
  expect(listLibrary(user.owner, foreign).works).toEqual([]);
  expect(listProjects(user.owner, foreign).projects).toEqual([]);
  expect(listLibrary(stranger.owner, own).works).toEqual([]);
  expect(() => projectContext(user.owner, record.id, foreign)).toThrow(/找不到/);
  expect(() => projectContext(stranger.owner, record.id, own)).toThrow(/找不到/);
  for (const [owner, entry] of [[user.owner, foreign], [stranger.owner, own]]) {
    expect(() => saveRecord(owner, { ...input(entry), id: record.id, version: 1 })).toThrow(/找不到/);
    await expect(loadEditor(owner, record.id, entry)).rejects.toThrow();
  }
  const templates = listLibrary(user.owner, foreign).templates;
  expect(templates).toMatchObject([{ id: template.id, canUpdateFromEntry: false }]);
  expect(() => saveRecord(user.owner, { ...input(foreign), kind: "template", id: template.id, version: 1 })).toThrow(/找不到/);
  const copied = saveRecord(user.owner, { ...input(foreign), kind: "template" });
  expect(copied.id).not.toBe(template.id);
  expect(copied.cardId).toBe(foreign);
  expect(withLibrary(db => db.prepare("SELECT card FROM records WHERE id=?").get(template.id)?.card)).toBe(template.cardId);
});

it("旧生成任务通过当前入口读写均校验同店及凭证，确认分镜不改原始来源", async () => {
  const user = session(), stranger = session();
  const online = getShopStorefrontEntry(shop.merchant.id)!.card.cardId;
  const foreign = getShopStorefrontEntry(other.merchant.id)!.card.cardId;
  const job = generation(user.owner);
  withGenerationLibrary(db => db.prepare("UPDATE a2_generations SET status='review',plan='原分镜' WHERE id=?").run(job.id));
  const params = { params: Promise.resolve({ id: job.id }) };
  expect(listGenerations(user.owner, online).map(row => row.id)).toEqual([job.id]);
  expect(listGenerations(user.owner, foreign)).toEqual([]);
  expect(listGenerations(stranger.owner, online)).toEqual([]);
  for (const [cookie, entry] of [[user.cookie, foreign], [stranger.cookie, online]]) {
    const path = "/api/a2/generations/" + job.id + "?cardId=" + entry;
    expect((await getJob(request(path, cookie), params)).status).toBe(404);
    expect((await approveJob(request(path, cookie, { plan: "无权限修改" }), params)).status).toBe(404);
  }
  const path = "/api/a2/generations/" + job.id + "?cardId=" + online;
  expect((await getJob(request(path, user.cookie), params)).status).toBe(200);
  const approved = await approveJob(request(path, user.cookie, { plan: "从主页继续编辑的分镜" }), params);
  expect(approved.status).toBe(202);
  expect((await approved.json()).job).toMatchObject({ id: job.id, cardId: job.cardId, status: "rendering" });
  expect(withGenerationLibrary(db => db.prepare("SELECT card,json_extract(payload,'$.cardId') AS original FROM a2_generations WHERE id=?").get(job.id)))
    .toEqual({ card: job.cardId, original: job.cardId });
});


it("线上剪辑台列表提供本次授权入口供新建，工作台总列表不混入系统线上卡", () => {
  const user = session(), entry = getShopStorefrontEntry(shop.merchant.id)!;
  const scoped = listProjects(user.owner, entry.card.cardId);
  expect(scoped.cards.find(card => card.cardId === entry.card.cardId)).toEqual({
    cardId: entry.card.cardId, name: shop.merchant.name,
  });
  expect(entry.card.cardId).not.toBe(shop.cards[0].cardId);
  expect(listProjects(user.owner, null).cards.some(card => card.cardId === entry.card.cardId)).toBe(false);
});
