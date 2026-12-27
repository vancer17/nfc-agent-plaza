/** 验证一次真实开始、提交原子性、观察截止快照、上海时段与历史未采集。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { a1TaskClaims } from "@/domain/a1/task";
import { readB1Evidence } from "@/server/b1/evidence";
import { initializeA1Funnel, readA1FunnelRows } from "./a1-funnel";
import { recordVisit } from "./activity";
import { createShop, saveShop, withShopDb } from "./store";
import { reviewReady } from "../../../test/fixtures/review";

let directory: string;
function time(value: string) { vi.setSystemTime(new Date("2026-12-07T" + value + ":00.000Z")); }
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "a1-task-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.useFakeTimers({ toFake: ["Date"] });
  time("01:00");
  withShopDb(initializeA1Funnel);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(directory, {recursive:true, force:true});
});
function create(name: string) {
  const draft = createShop(name, { name, category:"restaurant" });
  return saveShop(name, draft.merchant.id, reviewReady({ ...draft, enabledApps:["a1"], status:"active" }));
}

it("页面访问未评分不进入分母，重试只计一次；延迟的旧步骤和跨门店不会污染统计", () => {
  const shop = create("甲店"), other = create("乙店");
  const card = shop.cards[0].cardId;
  recordVisit(card, randomUUID());
  time("01:03");
  const id = randomUUID();
  const start = { step: "details", source: "directory", sequence: 1 } as const;
  recordVisit(card, id, undefined, undefined, start);
  recordVisit(card, id, undefined, undefined, start);
  recordVisit(other.cards[0].cardId, randomUUID(), undefined, undefined, start);
  time("01:05");
  recordVisit(card, id, undefined, undefined, { ...start, step: "draft", sequence: 3 });
  time("01:06");
  recordVisit(card, id, undefined, undefined, { ...start, step: "rating", sequence: 2 });
  time("01:16");
  const pending = readB1Evidence(shop).funnel!;
  expect(pending.current).toMatchObject({ coverage:"partial", started:1, completed:0, pending:1, idle:0, rate:0,
    sources:{directory:1}, lastSteps:{} });
  expect(pending.previous.coverage).toBe("none");
  expect(a1TaskClaims(pending)[0].observation).not.toContain("对照期");
  time("01:35");
  const idle = readB1Evidence(shop).funnel!;
  expect(idle.current).toMatchObject({ started:1, idle:1, pending:0, lastSteps:{draft:1} });
  expect(a1TaskClaims(idle).some(claim => claim.id === "a1-task-last-draft")).toBe(true);
  time("01:40");
  recordVisit(card, id, undefined, undefined, { ...start, step:"private_feedback", sequence:4 });
  time("01:41");
  const feedback = { score: 1, tagIds: [], itemId:null, text:"本次等候偏久。" };
  recordVisit(card,id,feedback);
  recordVisit(card,id,feedback);
  time("01:42");
  const finished = readB1Evidence(shop).funnel!;
  expect(finished.current).toMatchObject({ started:1, completed:1, pending:0, idle:0, rate:100, lastSteps:{} });
  const old = readB1Evidence(shop, "week", new Date("2026-12-07T01:35:00.000Z"));
  expect(old.funnel!.current).toMatchObject({ completed:0,idle:1,lastSteps:{draft:1} });
  expect(readA1FunnelRows(shop.merchant.id,old.current).records[0]).toMatchObject({ origin:"directory",firstStep:"details",step:"draft",completedAt:null });
});

it("采集前的成功反馈不回填任务，失败的提交不关闭任务，点位分支来源独立", () => {
  const shop = create("小店");
  const card = shop.cards[0].cardId;
  const id = randomUUID();
  recordVisit(card,randomUUID(),{ score:1,tagIds:[],itemId:null,text:"仅有历史提交" });
  recordVisit(card,id,undefined,undefined,{ sequence:1,step:"private_feedback",source:"point" });
  expect(() => recordVisit(card,id,{ score:2,tagIds:[],itemId:null,text:"   " })).toThrow();
  time("02:00");
  const funnel = readB1Evidence(shop).funnel!;
  expect(funnel.current).toMatchObject({ started:1, completed:0, sources:{ point:1 }, lastSteps:{private_feedback:1} });
  const old = readB1Evidence(shop,"lastWeek").funnel!;
  expect(old.current).toMatchObject({ coverage:"none", rate:null });
});
