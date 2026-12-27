import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShopConfig } from "@/domain/shops";
import { createShop, saveShop } from "@/server/shops/store";
import { saveRecord, insertAsset } from "@/server/a2/library";
import { getGeneration, withGenerationLibrary } from "@/server/a2/generation-store";
import { GET as index } from "@/app/api/a2/projects/route";
import { GET as detail } from "@/app/api/a2/projects/[id]/route";
import { identity } from "@/server/a2/http";
import { listProjects, projectContext } from "./projects";
import { reviewReady } from "../../../test/fixtures/review";

let dir: string, shop: ShopConfig, other: ShopConfig;
function open(name: string) {
  const draft = createShop("operator", { name, category: "restaurant" });
  return saveShop("operator", draft.merchant.id, { ...draft, status: "active", enabledApps: ["a2"], a2SamplePack: "noodle" });
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "c1-projects-"));
  vi.stubEnv("SHOP_DATA_DIR", join(dir, "shops"));
  vi.stubEnv("A2_DATA_DIR", join(dir, "a2"));
  shop = open("南门店"); other = open("北门店");
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
function save(owner: string, point: ShopConfig, kind = "work") {
  return saveRecord(owner, { cardId: point.cards[0].cardId, kind, platform: "douyin", name: "午餐短片",
    shots: [{ id: "s", assetId: "noodle-beef", durationFrames: 30, startFrame: 0, text: "", fit: "cover", muted: true, replaceable: false }] });
}
function source(id: string, owner: string, card: string, workId: string, status = "succeeded") {
  withGenerationLibrary(db => db.prepare(`INSERT INTO a2_generations(id,owner,card,work,request_key,payload,status,progress,created,updated)
    VALUES(?,?,?,?,?,'{}',?,'{}','2026-01-01','2026-01-01')`).run(id, owner, card, workId, id, status));
}
describe("C1 工程入口", () => {
  it("按设备、点位和真实归档关系定位作品，保留未迁移的作品与母版", () => {
    const film = save("first", shop), template = save("first", other, "template"), manual = save("first", shop);
    const stranger = save("second", shop);
    source("different-job-id", "first", film.cardId, film.id);
    expect(() => getGeneration("first", "different-job-id", other.cards[0].cardId)).toThrow(/找不到/);
    source("foreign-job", "second", manual.cardId, manual.id);
    source("different-point", "first", template.cardId, manual.id);
    source("failed-job", "first", manual.cardId, manual.id, "failed");
    expect(new Set(listProjects("first", null).projects.map(p => p.id))).toEqual(new Set([film.id, template.id, manual.id]));
    expect(listProjects("first", template.cardId.toLowerCase()).projects).toMatchObject([{ id: template.id, sourceJobId: null }]);
    expect(projectContext("first", film.id)).toMatchObject({ sourceJobId: "different-job-id", record: { id: film.id, sourceJobId: "different-job-id" } });
    expect(projectContext("first", manual.id).sourceJobId).toBeNull();
    expect(() => projectContext("first", stranger.id)).toThrow(/找不到/);
    expect(withGenerationLibrary(db => db.prepare("SELECT count(*) AS n FROM occ_projects").get()?.n)).toBe(0);
  });
  it("点位停开后列表及详情同时收回，重新开通恢复旧工程", () => {
    const film = save("first", shop);
    const paused = saveShop("operator", shop.merchant.id, reviewReady({ ...shop, enabledApps: ["a1"] }));
    expect(listProjects("first", null).projects).toHaveLength(0);
    expect(() => listProjects("first", film.cardId)).toThrow(/未开放/);
    expect(() => projectContext("first", film.id)).toThrow(/未开放/);
    saveShop("operator", shop.merchant.id, { ...paused, enabledApps: ["a2"] });
    expect(projectContext("first", film.id).record.id).toBe(film.id);
  });
  it("详情只列点位样片和本人素材。详情、失败响应及项目列表禁止公共缓存", async () => {
    const url = "http://localhost/api/a2/projects";
    const res = await index(new Request(url));
    const cookie = res.headers.get("Set-Cookie")!.split(";")[0];
    const req = new Request(url, { headers: { cookie } });
    const owner = identity(req).owner, film = save(owner, shop);
    for (const [ownerId, id] of [[owner, "usr_first"], ["other", "usr_other"]]) {
      insertAsset(ownerId, { id, name: id, kind: "image", frames: null, width: 90, height: 160, bytes: 123 });
    }
    const args = { params: Promise.resolve({ id: film.id }) };
    const own = await detail(req, args);
    expect(own.status).toBe(200);
    const scoped = (card: string) => detail(new Request(url + "?cardId=" + card, { headers: { cookie } }), args);
    expect((await scoped(film.cardId.toLowerCase())).status).toBe(200);
    const wrongPoint = await scoped(other.cards[0].cardId);
    expect(wrongPoint.status).toBe(404);
    expect(await wrongPoint.json()).toEqual({ error: "找不到这个剪辑工程。" });
    const data = await own.json();
    expect(data.privateIds).toEqual(["usr_first"]);
    expect(data.assets.map((a: { id: string }) => a.id)).toContain("noodle-beef");
    expect(data.assets.map((a: { id: string }) => a.id)).not.toContain("usr_other");
    const missing = await detail(new Request(url), args);
    const otherSession = identity(new Request(url), true);
    const foreign = await detail(new Request(url, { headers: { cookie: otherSession.cookie!.split(";")[0] } }), args);
    expect([missing.status, foreign.status]).toEqual([401, 404]);
    for (const response of [res, own, missing, foreign]) {
      expect(response.headers.get("Vary")).toContain("Cookie");
      expect(response.headers.get("Cache-Control")).toContain("no-store");
    }
  });
});
