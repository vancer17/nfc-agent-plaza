/** 侧栏数量与反馈状态使用临时门店库，覆盖经营者隔离、范围记忆及审核状态转换。 */
// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/b2/pending-count/route";
import type { B2Task } from "@/domain/b2/schema";
import type { ShopConfig } from "@/domain/shops";
import { recordVisit } from "@/server/shops/activity";
import { createShop, saveShop } from "@/server/shops/store";
import { reviewReady } from "../../../test/fixtures/review";
import { createB2Task, patchB2Task, reviewB2Tasks, saveB2Preferences } from "./repository";
import { feedbackReplyStates } from "./summary";

vi.mock("@/server/merchant-context", /** 测试会话只固定经营者，任务和反馈都使用真实仓储。 */ () => import("@/test/merchant-context"));

let directory: string;
const owner = "summary-owner";

beforeEach(/** 每个测试使用独立数据库。 */ (): void => {
  directory = mkdtempSync(join(tmpdir(), "b2-summary-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
});

afterEach(/** 清理临时门店库并恢复环境。 */ (): void => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

/** 关闭后台任务，显式控制待确认稿及其版本。 */
function store(merchant = owner): ShopConfig {
  const initial = createShop(merchant, { name: "测试门店", category: "restaurant" });
  const shopId = initial.merchant.id;
  saveB2Preferences(merchant, { shopId, autoDraft: false, voice: "", examples: [], version: 0 });
  return saveShop(merchant, shopId, reviewReady({ ...initial, status: "active", enabledApps: ["a1"] }));
}

/** 创建真实内部反馈并通过已有接口保存一份稿件。 */
function draft(shop: ShopConfig, text: string, merchant = owner): B2Task {
  const feedbackId = randomUUID();
  recordVisit(shop.cards[0].cardId, feedbackId, { text, score: 2, itemId: null, tagIds: [] });
  const task = createB2Task(merchant, { shopId: shop.merchant.id, feedbackId, mode: "feedback" });
  return patchB2Task(merchant, task.id, { action: "save_draft", revision: task.revision, draft: "抱歉给您添麻烦了。" });
}

/** 查询工作台角标，可带上一次记住的范围。 */
function count(query = "", cookie = ""): Promise<Response> {
  return GET(new Request("http://site.test/api/b2/pending-count" + query, { headers: { cookie } }));
}

it("无反馈时返回零；有反馈时仅统计同经营者待确认稿，需核实稿计入，历史与未起草不计入",
  /** 真实反馈、审核决定和访问控制共用门店数据库。 */
  async (): Promise<void> => {
    expect(await (await count()).json()).toEqual({ count: 0 });
    const first = store(), second = store(), outside = store("other");
    const verify = draft(first, "请核实重复收费。");
    const adopted = draft(first, "上菜有点慢。");
    const other = draft(outside, "隔壁店铺。", "other");
    draft(second, "服务太慢了。");
    const unstarted = randomUUID();
    recordVisit(first.cards[0].cardId, unstarted, { text: "请尽快上菜。", score: 1, itemId: null, tagIds: [] });
    createB2Task(owner, { shopId: first.merchant.id, feedbackId: unstarted, mode: "feedback" });
    const item = { id: adopted.id, revision: adopted.revision, draftVersion: adopted.draftVersion };
    reviewB2Tasks(owner, { shopId: first.merchant.id, action: "adopt", scope: "single", items: [item] });
    const response = await count("?scope=all");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ count: 2 });
    const cookie = "workspace_scope=shop-" + first.merchant.id;
    expect(await (await count("", cookie)).json()).toEqual({ count: 1 });
    expect(await (await count("?scope=all", cookie)).json()).toEqual({ count: 2 });
    expect(await (await count("?shop=" + first.merchant.id)).json()).toEqual({ count: 1 });
    expect((await count("?shop=" + outside.merchant.id)).status).toBe(404);
    expect((await count("?shop=" + first.merchant.id + "&shop=" + second.merchant.id)).status).toBe(400);
    expect((await count("?shop=" + first.merchant.id + "&scope=all")).status).toBe(404);
    const states = feedbackReplyStates(owner, [verify.review.id, adopted.review.id, unstarted, other.review.id]);
    expect(states).toEqual(new Map([[verify.review.id, "ready"], [adopted.review.id, "adopted"], [unstarted, "pending"]]));
  });
