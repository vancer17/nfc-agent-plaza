import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reviewSelectionKey } from "@/domain/shops";
import { reviewReady } from "../../../test/fixtures/review";
import { readActivity, readReviewClicks, recordVisit } from "./activity";
import { createShop, saveShop } from "./store";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "shop-feedback-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it("一次访问只计一次，重复确认幂等，历史反馈保留提交时的门店和事实名称", () => {
  const draft = createShop("owner", { name: "星光网咖", category: "internet_cafe" });
  const id = draft.merchant.id;
  const ready = reviewReady({ ...draft, status: "active", enabledApps: ["a1"] });
  const shop = saveShop("owner", id, {
    ...ready,
    facts: [...ready.facts, { id: "fixture_environment", dimension: "环境", label: "环境整洁", itemId: null, enabled: true }],
  });
  const card = shop.cards[0].cardId;
  const fact = shop.facts.find(entry => entry.enabled)!;
  const visit = randomUUID();
  const feedback = { itemId: null, score: 4, tagIds: [fact.id], text: "这张椅子坐起来挺舒服。" };
  recordVisit(card, visit);
  recordVisit(card, visit, feedback);
  recordVisit(card, visit, feedback);
  expect(() => recordVisit(card, visit, { ...feedback, score: 3 })).toThrow("已经提交");
  const changed = saveShop("owner", id, { ...shop, merchant: { ...shop.merchant, name: "星光新店" },
    facts: shop.facts.map(entry => entry.id === fact.id ? { ...entry, enabled: false } : entry) });
  expect(() => recordVisit(card, randomUUID(), feedback, reviewSelectionKey(shop, null, [fact.id]))).toThrow("门店配置已更新");
  const { visits, feedbacks } = readActivity([changed]);
  expect(visits).toHaveLength(1);
  expect(visits[0].count).toBe(1);
  expect(feedbacks).toHaveLength(1);
  expect(feedbacks[0].feedbackId).toBe(visit);
  expect(readActivity([changed]).feedbacks[0].feedbackId).toBe(visit);
  expect(feedbacks[0]).toMatchObject({ shopName: "星光网咖", facts: [{ label: fact.label }], text: feedback.text });
  expect(() => recordVisit(card, randomUUID(), feedback)).toThrow("选项已更新");
  expect(() => recordVisit(card, randomUUID(), { ...feedback, text: "  ", tagIds: [] })).toThrow("无效");
  saveShop("owner", id, { ...changed, status: "paused" });
  expect(() => recordVisit(card, randomUUID())).toThrow("暂未开放");
  expect(readActivity([changed]).visits[0].count).toBe(1);
});

it("仅开放 A2 的扫码点位按访问计数，不能用该点位提交 A1 评论或内部反馈", () => {
  const draft = createShop("owner", { name: "街角工作室", category: "restaurant" });
  const shop = saveShop("owner", draft.merchant.id, { ...draft, status: "active", enabledApps: ["a2"] });
  const cardId = shop.cards[0].cardId;
  recordVisit(cardId, randomUUID());
  expect(() => recordVisit(cardId, randomUUID(), { itemId: null, score: 2, text: "等候有点久", tagIds: [] })).toThrow(/暂未开放评价/);
  expect(readActivity([shop]).visits[0].count).toBe(1);
  expect(readActivity([shop]).feedbacks).toEqual([]);
});

it("移除点位后按原门店归集访问，名称取最后一次访问时的记录", () => {
  const draft = createShop("owner", { name: "上午餐馆", category: "restaurant" });
  const shop = saveShop("owner", draft.merchant.id, reviewReady({
    ...draft, status: "active", enabledApps: ["a1"],
    cards: draft.cards.map(card => ({ ...card, pointLabel: "Z桌" })),
  }));
  const card = shop.cards[0];
  recordVisit(card.cardId, randomUUID());
  const renamed = saveShop("owner", shop.merchant.id, {
    ...shop, cards: [{ ...card, pointLabel: "A桌" }],
  });
  recordVisit(card.cardId, randomUUID());
  const replaced = saveShop("owner", shop.merchant.id, {
    ...renamed, cards: [{ ...card, cardId: "", pointId: randomUUID(), pointLabel: "前台" }],
  });
  expect(readActivity([replaced]).visits).toEqual([{
    shopId: shop.merchant.id, cardId: card.cardId, pointLabel: "A桌", count: 2, source: "point",
  }]);
});

it("同一访问的多次平台点击只累计入口点击，不生成反馈或重复计访", () => {
  const draft = createShop("owner", { name: "湖边餐厅", category: "restaurant" });
  const id = draft.merchant.id;
  const shop = saveShop("owner", id, reviewReady({ ...draft, status: "active", enabledApps: ["a1"],
    merchant: { ...draft.merchant, reviewTargets: [
      { id: "legacy", platform: "dianping", displayName: "大众点评", webUrl: "https://m.dianping.com/shop/1", appUrl: "dianping://" },
    ] } }));
  const card = shop.cards[0].cardId;
  const visit = randomUUID();
  const click = (platform: string) => recordVisit(card, visit, undefined, undefined, undefined, platform);
  click("dianping");
  click("dianping");
  expect(() => click("other")).toThrow("评价平台已更新");
  expect(readReviewClicks([shop])).toEqual([{ platform: "dianping", name: "大众点评", clicks: 2 }]);
  expect(readReviewClicks([createShop("other", { name: "另一家店", category: "other" })])).toEqual([]);
  expect(readActivity([shop]).visits[0].count).toBe(1);
  expect(readActivity([shop]).feedbacks).toEqual([]);
  saveShop("owner", id, { ...shop, enabledApps: ["a2"] });
  expect(() => click("dianping")).toThrow("暂未开放评价");
});

it.each([1, 2, 3, 4, 5])("%i 星可提交无标签原文或店内整理稿，按提交方式校验长度和幂等性", score => {
  const draft = createShop("owner", { name: "体验店", category: "other" });
  const shop = saveShop("owner", draft.merchant.id, { ...draft, status: "active", enabledApps: ["a1"] });
  const card = shop.cards[0].cardId;
  const id = randomUUID();
  const input = { itemId: null, score, tagIds: [], text: "好", contentKind: "original" as const };
  recordVisit(card, id, input);
  expect(() => recordVisit(card, id, { ...input, contentKind: "assisted" })).toThrow("已经提交");
  recordVisit(card, randomUUID(), { ...input, text: "好".repeat(2000) });
  recordVisit(card, randomUUID(), { ...input, contentKind: "assisted" });
  expect(() => recordVisit(card, randomUUID(), { ...input, text: "好".repeat(2001) })).toThrow("无效");
  expect(() => recordVisit(card, randomUUID(), { ...input, contentKind: "assisted", text: "好".repeat(201) })).toThrow("无效");
  const { feedbacks } = readActivity([shop]);
  expect(feedbacks.filter(row => row.contentKind === "original")).toHaveLength(2);
  expect(feedbacks.filter(row => row.contentKind === "assisted")).toHaveLength(1);
});
