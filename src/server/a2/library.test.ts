/** A2 私有资料验收：拥有者、版本和模板引用在跨设备与跨门店时正确区分。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteRecord, insertAsset, listLibrary, ownedAsset, removeAsset, saveRecord } from "./library";
import { createShop, saveShop } from "@/server/shops/store";
import type { ShopConfig } from "@/domain/shops";
import { identity, sameOrigin } from "./http";
import { reviewReady } from "../../../test/fixtures/review";

let dir = "";
let shop: ShopConfig;
let other: ShopConfig;
function registerVideoShop(name: string, pack: ShopConfig["a2SamplePack"]): ShopConfig {
  const draft = createShop("manager", { name, category: "restaurant" });
  return saveShop("manager", draft.merchant.id, { ...draft, status: "active", enabledApps: ["a2"], a2SamplePack: pack });
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "a2-test-"));
  vi.stubEnv("A2_DATA_DIR", join(dir, "library"));
  vi.stubEnv("SHOP_DATA_DIR", join(dir, "shops"));
  shop = registerVideoShop("新登记面馆", "noodle");
  other = registerVideoShop("另一家店", null);
  base.cardId = shop.cards[0].cardId;
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

const personal = { id: "usr_cam", kind: "video" as const, name: "我的镜头", width: 180, height: 320, frames: 90, bytes: 1024 };
const shot = { id: "shot-one", assetId: "noodle-beef", startFrame: 0, durationFrames: 30, text: "午饭", fit: "cover", muted: true, replaceable: false };
const base = { kind: "work", cardId: "", name: "同一个名字", platform: "douyin", shots: [shot] };

describe("顾客私有资料库", () => {
  it("首次读取生成不可猜的 HttpOnly 身份，禁止跨站写入", () => {
    const url = "https://plaza.example/api/a2/library";
    const session = identity(new Request(url), true);
    expect(session.cookie).toContain("HttpOnly");
    expect(session.cookie).toContain("Secure");
    expect(identity(new Request(url, { headers: { cookie: session.cookie!.split(";")[0] } })).owner).toBe(session.owner);
    expect(() => identity(new Request(url))).toThrow();
    expect(() => sameOrigin(new Request(url, { headers: { origin: "https://other.example" } }))).toThrow();
  });
  it("关闭一路应用立即阻止该卡读取或保存，重新开通可恢复原所有者作品", () => {
    const saved = saveRecord("one", base);
    const disabled = saveShop("manager", shop.merchant.id, reviewReady({ ...shop, enabledApps: ["a1"] }));
    expect(() => listLibrary("one", base.cardId)).toThrow(/未开放/);
    expect(() => saveRecord("one", { ...base, id: saved.id, version: 1 })).toThrow(/未开放/);
    expect(() => listLibrary("one", "N8D2A1")).toThrow(/未开放/);
    saveShop("manager", shop.merchant.id, { ...disabled, enabledApps: ["a1", "a2"] });
    expect(listLibrary("one", base.cardId).works.map(work => work.id)).toEqual([saved.id]);
  });
  it("允许不同用户使用同名，不向其他用户泄露条目、私有素材与编辑权限", () => {
    const first = saveRecord("one", base);
    const second = saveRecord("two", base);
    expect(first.id).not.toBe(second.id);
    expect(listLibrary("two", base.cardId).works.map((w) => w.id)).toEqual([second.id]);
    expect(() => saveRecord("two", { ...base, id: first.id, version: 1 })).toThrow();
    expect(() => deleteRecord("two", first.id)).toThrow();
    insertAsset("one", personal);
    expect(() => ownedAsset("two", personal.id)).toThrow();
    expect(() => removeAsset("two", personal.id)).toThrow();
    expect(() => saveRecord("two", { ...base, shots: [{ ...shot, assetId: personal.id }] })).toThrow();
  });
  it("结构母版去除可替换镜头内容，作品不能保存空槽；过期版本无法覆盖新版本", () => {
    insertAsset("one", personal);
    const template = saveRecord("one", { ...base, kind: "template", shots: [
      { ...shot, assetId: personal.id, startFrame: 30, replaceable: true },
    ] });
    expect(template.shots[0]).toMatchObject({ assetId: null, startFrame: 0, text: "午饭" });
    expect(() => saveRecord("one", { ...base, shots: template.shots })).toThrow();
    expect(() => saveRecord("one", { ...base, shots: [{ ...shot, assetId: personal.id, startFrame: 61 }] })).toThrow();
    const first = saveRecord("one", { ...base, shots: [{ ...shot, focusX: 35, focusY: 83, textStyle: "title" }] });
    expect(first.shots[0]).toMatchObject({ focusX: 35, focusY: 83, textStyle: "title" });
    const updated = saveRecord("one", { ...base, id: first.id, version: 1 });
    expect(updated.version).toBe(2);
    expect(() => saveRecord("one", { ...base, id: first.id, version: 1 })).toThrow();
  });
  it("不同点位可套个人母版，外店固定镜头转为空槽；素材仍在使用时保留原件", () => {
    insertAsset("one", personal);
    const t = saveRecord("one", { ...base, kind: "template", shots: [shot, { ...shot, id: "cam", assetId: personal.id }] });
    expect(listLibrary("one", other.cards[0].cardId).templates[0].shots.map((s) => s.assetId)).toEqual([null, personal.id]);
    expect(listLibrary("one", base.cardId).templates[0].shots[0].assetId).toBe("noodle-beef");
    expect(() => saveRecord("one", { ...base, cardId: other.cards[0].cardId })).toThrow();
    expect(() => removeAsset("one", personal.id)).toThrow();
    deleteRecord("one", t.id);
    expect(removeAsset("one", personal.id)).toContain(personal.id);
  });
});
