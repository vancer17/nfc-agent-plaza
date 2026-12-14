import { afterEach, expect, it, vi } from "vitest";
import type { ShopConfig } from "@/domain/shops";
import { clearDraft, keepDraft, readDraft } from "./store-draft";

const key = "shop-edit:v1:test";
const saved: ShopConfig = {
  merchant: { id: "shop", name: "小馆", category: "restaurant", categoryLabel: "餐饮",
    description: "", address: "", businessHours: "", reviewTargets: [] },
  version: 3, status: "active", enabledApps: ["a1"], a2SamplePack: null,
  items: [], cards: [], facts: [], photos: [],
};

afterEach(() => {
  vi.unstubAllGlobals();
  clearDraft(key);
});

it("未填完的字段、输入空格与上传中断提示可以恢复，读取不会提交或修改服务端版本", () => {
  const shop: ShopConfig = {
    ...saved,
    merchant: { ...saved.merchant, name: "  新店名  ", reviewTargets: [
      { platform: "dianping", displayName: "大众点评", webUrl: "https:/", id: "one" },
    ] },
    cards: [{ cardId: "", pointId: "point", pointLabel: "", pointType: "entrance", merchantId: "shop" }],
    items: [{ id: "dish", merchantId: "shop", type: "dish", name: "", description: "" }],
    facts: [{ id: "fact", dimension: "", label: "", itemId: null, enabled: true }],
  };
  const draft = { shop, uploading: true };
  keepDraft(key, draft);
  expect(readDraft(key, saved)).toEqual(draft);
  expect(readDraft(key, { ...saved, version: 4 })).toEqual(draft);
  expect(saved.merchant.name).toBe("小馆");
});

it("忽略损坏、版本异常和跨店的草稿", () => {
  sessionStorage.setItem(key, "{");
  expect(readDraft(key, saved)).toBeNull();
  expect(sessionStorage.getItem(key)).toBeNull();
  for (const shop of [{ ...saved, version: 4 }, { ...saved, merchant: { ...saved.merchant, id: "other" } }]) {
    keepDraft(key, { shop, uploading: false });
    expect(readDraft(key, saved)).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
  }
});

it("禁用浏览器存储时仍能在站内返回后恢复，确认舍弃可以清除", () => {
  vi.stubGlobal("sessionStorage", undefined);
  keepDraft(key, { shop: saved, uploading: true });
  expect(readDraft(key, saved)?.uploading).toBe(true);
  clearDraft(key);
  expect(readDraft(key, saved)).toBeNull();
});
