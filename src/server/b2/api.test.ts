/** B2 API 以真实身份和仓储执行，只有模型调用使用测试替身。 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import type { B2Task } from "@/domain/b2/schema";
import { GET as workspace } from "@/app/api/b2/workspace/route";
import { POST as create } from "@/app/api/b2/tasks/route";
import { POST as review } from "@/app/api/b2/review/route";
import { GET as detail, PATCH as patch } from "@/app/api/b2/tasks/[id]/route";
import { POST as send } from "@/app/api/b2/tasks/[id]/messages/route";
import { PUT as preferences } from "@/app/api/b2/preferences/route";
import { recordVisit } from "@/server/shops/activity";
import { reviewReady } from "../../../test/fixtures/review";

import { createShop, requireOwnedShop, saveShop } from "@/server/shops/store";
import { RequestError } from "@/server/request";
import type { B2GenerationInput } from "./context";
import { b2DeliverySchema, type B2Delivery } from "./delivery";
import { B2GenerationError, type generateB2Reply } from "./generate";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

const generate = vi.hoisted(/** 保留真实生成器的输入和返回契约。 */ (): Mock<typeof generateB2Reply> => vi.fn<typeof generateB2Reply>());
vi.mock("@/server/b2/generate", async original => ({
  ...(await original<typeof import("@/server/b2/generate")>()), generateB2Reply: generate,
}));

const cookie = "shop_manager=" + "a".repeat(64);
const owner = createHash("sha256").update("a".repeat(64)).digest("hex");
let directory: string;
let task: B2Task;
let shopId: string;
const base = "http://site.test/api/b2";
const context = () => ({ params: Promise.resolve({ id: task.id }) });
function request(path: string, body?: unknown, headers: HeadersInit = { cookie }) {
  return new Request(base + path, {
    method: body === undefined ? "GET" : "POST", headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const output = b2DeliverySchema.parse({
  needsHuman: false,
  draft: "很抱歉让您等了这么久，也谢谢您对菜品口味的认可。",
});

beforeEach(async () => {
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  directory = mkdtempSync(join(tmpdir(), "b2-api-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  generate.mockReset();
  const initial = createShop(owner, { name: "小城饭馆", category: "restaurant" });
  const shop = saveShop(owner, initial.merchant.id, reviewReady({ ...initial, status: "active", enabledApps: ["a1"] }));
  shopId = shop.merchant.id;
  const feedbackId = randomUUID();
  recordVisit(shop.cards[0].cardId, feedbackId, { text: "菜味道不错，但等了四十分钟。", score: 2, itemId: null, tagIds: [] });
  const response = await create(request("/tasks", { shopId, mode: "feedback", feedbackId }));
  expect(response.status).toBe(201);
  task = (await response.json()).task as B2Task;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it("工作区、详情及偏好接口返回无缓存经营数据，新设备仍读到已有任务", async () => {
  const response = await workspace(request("/workspace?shop=" + shopId));
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toMatchObject({ currentShop: { id: shopId }, feedbacks: [{ sourceKind: "internal_feedback" }], tasks: [{ id: task.id }] });
  const fresh = await workspace(request("/workspace", undefined, {}));
  expect(fresh.headers.get("set-cookie")).toBeNull();
  expect(await fresh.json()).toMatchObject({ currentShop: { id: shopId }, tasks: [{ id: task.id }] });
  expect((await detail(request("/tasks/" + task.id), context())).status).toBe(200);
  const saved = await preferences(request("/preferences", { shopId, version: 0, voice: "自然", policy: "", contact: "", examples: [] }));
  expect(await saved.json()).toMatchObject({ preferences: { version: 1, voice: "自然" } });
});

it("跨站、范围外任务与损坏输入在模型调用前拒绝", /** 非法组合不得受理或修改已存任务。 */ async (): Promise<void> => {
  const body = { action: "revise", revision: task.revision, message: "起草回复" };
  expect((await send(request("/tasks/" + task.id + "/messages", body, { cookie, origin: "https://other.test" }), context())).status).toBe(403);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await send(request("/tasks/" + task.id + "/messages", body, {}), context())).status).toBe(404);
  expect((await send(request("/tasks/" + task.id + "/messages", body, { cookie: "shop_manager=" + "b".repeat(64) }), context())).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  const path = "/tasks/" + task.id + "/messages";
  for (const invalid of [
    { ...body, unauthorized: true }, { ...body, action: "draft" }, { ...body, shortcut: "shorten" },
    { ...body, action: "retry", requestId: randomUUID() }, { ...body, messageId: randomUUID() },
    { ...body, message: " " }, { ...body, message: "评".repeat(4001) },
  ]) {
    const rejected = await send(request(path, invalid), context());
    expect(rejected.status).toBe(422);
    expect(await rejected.json()).not.toHaveProperty("task");
  }
  const shortcut = { action: "revise", shortcut: "rephrase", revision: task.revision };
  expect((await send(request(path, shortcut), context())).status).toBe(409);
  expect((await (await detail(request("/tasks/" + task.id), context())).json()).task).toEqual(task);
  expect(generate).not.toHaveBeenCalled();
});

it("升级前的起草按钮不写入消息，旧重试不能猜测请求，新商家原话即使相同也保留",
  /** 仅在 HTTP 入口兼容旧客户端，仓储和回执使用统一的请求契约。 */
  async (): Promise<void> => {
    const path = "/tasks/" + task.id + "/messages";
    const message = "请根据这条评价直接写一段自然、可使用的商家回复。已有信息足够回应的部分先完整写好，不需要补充原因或处理记录。";
    generate.mockRejectedValueOnce(new RequestError(503, "请稍后重试。"));
    const first = await send(request(path, { revision: task.revision, message }), context());
    const { task: failed }: { task: B2Task } = await first.json();
    expect(failed.request?.action).toBe("draft");
    expect(failed.messages).toMatchObject([{ role: "assistant", kind: "error" }]);
    const legacyRetry = "请重试上一条尚未完成的回复请求，沿用已有资料和当前草稿。";
    expect((await send(request(path, { revision: failed.revision, message: legacyRetry }), context())).status).toBe(422);
    generate.mockRejectedValueOnce(new B2GenerationError("cancelled"));
    const next = await send(request(path, { action: "revise", revision: failed.revision, message }), context());
    expect(next.status).toBe(499);
    expect(await next.json()).toMatchObject({ task: {
      request: null, run: null, runError: null,
      messages: [{ role: "assistant" }, { role: "user", source: "merchant", content: message }],
    } });
    expect(generate).toHaveBeenCalledTimes(2);
  });

it("模型调用期间用户消息已可恢复，并发请求不会重复运行，完成结果可重新读取", /** 核对调用边界和成功回执。 */ async (): Promise<void> => {
  const entered = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<B2Delivery>();
  generate.mockImplementationOnce(/** 暂停交付以检验并发归属。 */ (): Promise<B2Delivery> => {
    entered.resolve();
    return complete.promise;
  });
  const pending = send(request("/tasks/" + task.id + "/messages", { revision: task.revision, message: "帮我回复，不要套话。" }), context());
  await entered.promise;
  const running: B2Task = (await (await detail(request("/tasks/" + task.id), context())).json()).task;
  expect(running.run).not.toBeNull();
  expect(running.messages[0].content).toBe("帮我回复，不要套话。");
  expect((await send(request("/tasks/" + task.id + "/messages", { revision: running.revision, message: "重复请求" }), context())).status).toBe(409);
  complete.resolve(output);
  const response = await pending;
  expect(response.status).toBe(200);
  const finished: B2Task = (await response.json()).task;
  expect(finished).toMatchObject({ run: null, draft: output.draft, draftVersion: 1, approvedVersion: null, analysis: null, questions: [], replyNote: "" });
  expect(finished.generatedDraft).toEqual({ revision: finished.revision, draftVersion: 1, fields: [] });
  expect(finished).not.toHaveProperty("reviewedDraft");
  expect(generate).toHaveBeenCalledTimes(1);
  const input: B2GenerationInput = generate.mock.calls[0][0];
  expect(input).not.toHaveProperty("shop");
  expect(input).not.toHaveProperty("task");
  expect(input).not.toHaveProperty("verifyStore");
  expect(input.materials.merchantConversation).toMatchObject({ currentInput: "帮我回复，不要套话。", history: [] });
  expect(/** 已交付不能继续查询。 */ (): void => { input.readStore({ fields: ["hours"] }); }).toThrow(/更新/);
  expect((await (await detail(request("/tasks/" + task.id), context())).json()).task.draft).toBe(output.draft);
  const copied = await patch(request("/tasks/" + task.id, { action: "copied", revision: finished.revision, draftVersion: finished.draftVersion }), context());
  expect(copied.status).toBe(200);
  expect(await copied.json()).toMatchObject({ task: { approvedVersion: null, copiedDraftVersion: 1, manuallyRepliedAt: null, handlingStatus: "pending" } });
});

it("失败接口保留用户补充和已有草稿，原始供应商异常不会泄露或变成机械回复", async () => {
  const saved = await patch(request("/tasks/" + task.id, { action: "save_draft", revision: task.revision, draft: "已有人工草稿。" }), context());
  task = (await saved.json()).task as B2Task;
  generate.mockRejectedValueOnce(new Error("provider secret diagnostic"));
  const response = await send(request("/tasks/" + task.id + "/messages", { revision: task.revision, message: "请改得自然一点。" }), context());
  expect(response.status).toBe(502);
  const text = await response.text();
  expect(text).not.toContain("provider secret diagnostic");
  const body = JSON.parse(text) as { error: string; task: B2Task };
  expect(body.task.draft).toBe("已有人工草稿。");
  expect(body.task.messages.at(-2)?.content).toBe("请改得自然一点。");
  expect(body.task.messages.at(-1)?.kind).toBe("error");
  expect(body.task.run).toBeNull();
});

it("营业时间在本轮查询后变化，最终提交仍拒绝基于旧时间的回复",
  /** 模拟生成器已完成最后一次检查，另一连接恰在写回前修改本轮使用的资料。 */
  async (): Promise<void> => {
    const store = requireOwnedShop(owner, shopId);
    generate.mockImplementationOnce(
      /** 通过实际上下文查询，将变更放在末次检查和正式写回之间。 */
      async (input: B2GenerationInput): Promise<B2Delivery> => {
        input.readStore({ fields: ["hours"] });
        expect(input.isActive()).toBe(true);
        saveShop(owner, shopId, { ...store, merchant: { ...store.merchant, businessHours: "全天营业" } });
        return output;
      },
    );
    const response = await send(request("/tasks/" + task.id + "/messages", { action: "draft", revision: task.revision }), context());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      task: { draft: "", draftVersion: 0, run: null, request: { action: "draft" }, runError: expect.stringContaining("门店资料") },
    });
  });

it("超时返回原请求，重试时拒绝过期和重复提交，迟到结果不覆盖人工编辑", /** 暂停模型调用以核验真实在途版本。 */ async (): Promise<void> => {
  const path = "/tasks/" + task.id + "/messages";
  generate.mockRejectedValueOnce(new RequestError(504, "本次生成超时，请重试。"));
  const failed = await send(request(path, { action: "draft", revision: task.revision }), context());
  expect(failed.status).toBe(504);
  const { task: previous }: { task: B2Task } = await failed.json();
  const retry = { action: "retry", revision: previous.revision, requestId: previous.request?.id };
  expect((await send(request(path, { ...retry, revision: task.revision }), context())).status).toBe(409);
  const entered = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<B2Delivery>();
  generate.mockImplementationOnce(/** 等人工编辑后才交付。 */ (): Promise<B2Delivery> => {
    entered.resolve();
    return complete.promise;
  });
  const pending = send(request(path, retry), context());
  await entered.promise;
  const running: B2Task = (await (await detail(request("/tasks/" + task.id), context())).json()).task;
  expect(running.request).toEqual(previous.request);
  expect((await send(request(path, { ...retry, revision: running.revision }), context())).status).toBe(409);
  const edited = await patch(request("/tasks/" + task.id, { action: "save_draft", revision: running.revision, draft: "商家的最新编辑。" }), context());
  expect(edited.status).toBe(200);
  complete.resolve(output);
  const late = await pending;
  expect(late.status).toBe(409);
  const { task: current }: { task: B2Task } = await late.json();
  expect(current).toMatchObject({ draft: "商家的最新编辑。", request: null, run: null });
  expect((await send(request(path, { ...retry, revision: current.revision }), context())).status).toBe(409);
  expect(generate).toHaveBeenCalledTimes(2);
});

it("真实接口拒绝场景预演、旧确认写入和无效分页，不生成虚构任务",
  /** 历史预演入口关闭后，查询和命令不能绕过来源约束。 */ async (): Promise<void> => {
    const scenario = { shopId, mode: "rehearsal", scenario: { score: 1, text: "虚构的评价" } };
    expect((await create(request("/tasks", scenario))).status).toBe(422);
    expect((await patch(request("/tasks/" + task.id,
      { action: "confirm", revision: task.revision, draftVersion: 1 }), context())).status).toBe(422);
    for (const query of ["mode=rehearsal", "page=0", "page=1.5", "page=9007199254740992", "tab=unknown"]) {
      expect((await workspace(request("/workspace?" + query))).status).toBe(422);
    }
    expect(await (await workspace(request("/workspace?shop=" + shopId))).json()).toMatchObject({
      page: 1, total: 1, pendingCount: 1, historyCount: 0, tasks: [{ id: task.id }], preferences: { autoDraft: true },
    });
    expect(generate).not.toHaveBeenCalled();
  });

it("审核接口按来源与版本复核，手写稿可逐条采用但不能伪造批量资格",
  /** 不接受客户端声明的新旧交付记录。逐条决定、进入历史和撤销都不触发生成。 */ async (): Promise<void> => {
    const edit = { action: "save_draft", revision: task.revision, draft: "抱歉让您久等了。" };
    const basis = { revision: task.revision + 1, draftVersion: 1, fields: [] };
    for (const field of ["generatedDraft", "reviewedDraft"]) {
      expect((await patch(request("/tasks/" + task.id, { ...edit, [field]: basis }), context())).status).toBe(422);
    }
    const saved = await patch(request("/tasks/" + task.id, edit), context());
    const { task: current }: { task: B2Task } = await saved.json();
    const item = { id: current.id, revision: current.revision, draftVersion: current.draftVersion };
    const body = { shopId, action: "adopt", scope: "batch", items: [item] };
    expect((await review(request("/review", body, { cookie, origin: "https://other.test" }))).status).toBe(403);
    expect((await review(request("/review", { ...body, shopId: "other" }))).status).toBe(404);
    expect((await review(request("/review", { ...body, items: [item, item] }))).status).toBe(422);
    expect((await review(request("/review", { ...body, items: [{ ...item, draftVersion: 0 }] }))).status).toBe(409);
    vi.stubEnv("DEMO_MERCHANT_OWNER", "unrelated");
    expect((await review(request("/review", body))).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
    for (const field of ["generatedDraft", "reviewedDraft"]) {
      const forged = { ...item, [field]: { revision: item.revision, draftVersion: item.draftVersion, fields: [] } };
      expect((await review(request("/review", { ...body, items: [forged] }))).status).toBe(422);
    }
    expect((await review(request("/review", body))).status).toBe(409);
    expect((await review(request("/review", { ...body, action: "skip" }))).status).toBe(409);
    const single = { ...body, scope: "single" };
    const accepted = await review(request("/review", single));
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get("cache-control")).toContain("no-store");
    const { tasks }: { tasks: B2Task[] } = await accepted.json();
    expect(tasks).toMatchObject([{ decision: { kind: "adopt", draft: current.draft, draftVersion: current.draftVersion },
      handlingStatus: "pending", manuallyRepliedAt: null, automation: null }]);
    expect((await review(request("/review", single))).status).toBe(409);
    expect(await (await workspace(request("/workspace?shop=" + shopId + "&tab=pending"))).json()).toMatchObject({
      feedbacks: [], tasks: [], total: 0, historyCount: 1, pendingCount: 0,
    });
    expect(await (await workspace(request("/workspace?shop=" + shopId + "&tab=history"))).json()).toMatchObject({
      feedbacks: [{ id: current.review.id }], tasks: [{ id: current.id }], total: 1,
    });
    const undo = await review(request("/review", {
      ...body, action: "reopen", items: [{ ...item, revision: tasks[0].revision }],
    }));
    expect(await undo.json()).toMatchObject({ tasks: [{ decision: null, draft: current.draft }] });
    expect(generate).not.toHaveBeenCalled();
  });

it("关闭自动起草会取消当前队列，旧客户端省略开关也不会重新启用",
  /** 验证偏好接口与当前任务租约的联动。 */ async (): Promise<void> => {
    const settings = { shopId, version: 0, voice: "", examples: [] };
    const off = await preferences(request("/preferences", { ...settings, autoDraft: false }));
    expect(await off.json()).toMatchObject({ preferences: { autoDraft: false, version: 1 } });
    expect(await (await detail(request("/tasks/" + task.id), context())).json()).toMatchObject({
      task: { id: task.id, automation: null, run: null, messages: [] },
    });
    const oldClient = await preferences(request("/preferences", { ...settings, version: 1, voice: "自然" }));
    expect(await oldClient.json()).toMatchObject({ preferences: { autoDraft: false, version: 2 } });
    expect((await preferences(request("/preferences", { ...settings, autoDraft: true }))).status).toBe(409);
    expect(generate).not.toHaveBeenCalled();
  });

it("工作区仅接受可识别的来源和筛选值，组合筛选应用于整个队列", async () => {
  const path = "/workspace?shop=" + shopId;
  const filtered = await workspace(request(path + "&score=2&source=internal_feedback&priority=attention&status=queued&days=7"));
  expect(await filtered.json()).toMatchObject({ total: 1, feedbacks: [{ score: 2 }] });
  const multiple = await workspace(request(path + "&scores=5%2C2%2Cnone&source=internal_feedback&status=queued&days=7"));
  expect(await multiple.json()).toMatchObject({ total: 1, feedbacks: [{ score: 2 }] });
  expect(await (await workspace(request(path + "&scores=1,3,none"))).json()).toMatchObject({ total: 0, feedbacks: [] });
  expect(await (await workspace(request(path + "&scores=empty"))).json()).toMatchObject({ total: 0, feedbacks: [] });
  const hidden = await workspace(request(path + "&source=xiaohongshu"));
  expect(await hidden.json()).toMatchObject({ total: 0, feedbacks: [] });
  expect(await (await workspace(request(path + "&scope=auto"))).json())
    .toMatchObject({ total: 1, effectiveScores: [1, 2, 3], outsideReadyCount: 0 });
  expect(await (await workspace(request(path + "&scope=outside"))).json()).toMatchObject({ total: 0 });
  for (const invalid of ["source=rehearsal", "score=6", "days=-1", "status=unknown", "priority=0", "scope=any",
    "scope=auto&score=1", "scope=auto&scope=outside", "importId=1", "scope=auto&importId=" + randomUUID(),
    "score=2&importId=" + randomUUID(), "scores=", "scores=1,2,6", "scores=0", "scores=none,none", "scores=2,2",
    "scores=1,,2", "scores=3,", "scores=4,%205", "scores=3&scores=4", "scores=1,2&score=2", "scores=2&scope=auto",
    "scores=empty,none", "scores=1,empty", "scores=empty&scope=auto", "score=empty",
    "scores=1,none&scope=outside", "scores=1,3&importId=" + randomUUID()]) {
    expect((await workspace(request(path + "&" + invalid))).status).toBe(422);
  }
});
