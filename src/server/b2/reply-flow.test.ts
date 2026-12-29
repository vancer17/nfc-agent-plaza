// @vitest-environment node
/**
 * B2 三条起草入口的集成基线。仅替换外部模型，真实会话、门店、SDK 工具循环、
 * SQLite 租约与独立审校共同决定可见的正文、批次结果和审核资格。
 */
import { randomUUID } from "node:crypto";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { POST as batch } from "@/app/api/b2/batch/route";
import { POST as review } from "@/app/api/b2/review/route";
import { POST as send } from "@/app/api/b2/tasks/[id]/messages/route";
import {
  B2_PAGE_SIZE, b2CanBatch, b2ContentRisk, b2TaskRisk, type B2ImportRow, type B2Message, type B2SendMessage, type B2Task,
} from "@/domain/b2/schema";
import type { ShopConfig } from "@/domain/shops";
import { recordVisit } from "@/server/shops/activity";
import { saveShop } from "@/server/shops/store";
import { b2Post, openB2Shop, registerB2Merchant, setupB2Baseline, type B2Merchant } from "@/test/b2-baseline";
import { outbound } from "@/test/b2-evaluation-calls";
import { prepareTask } from "@/test/b2-evaluation-cases";
import type { ToolCall as Call } from "../../../e2e/b2-provider.mjs";
import { b2ReplyPairs, b2ReplySamples, type B2ReplySample } from "../../../test/fixtures/b2-reply";
import { getB2BatchProgress } from "./batch";
import type { B2ReplyMaterials } from "./context";
import { B2GenerationError } from "./generate";
import { B2_RUN_LEASE_MS, createB2Task, getB2Task, getB2Workspace, importB2Reviews, patchB2Task, saveB2Preferences } from "./repository";
import { advanceB2Draft } from "./worker";

/** 故意让候选稿包含未经授权的承诺，便于识别错误写回。 */
const candidate: Call = { name: "submitReply", input: { draft: "我们已安排专人联系您。" } };

/** 独立审校返回与候选不同的正文，便于核对实际交付版本。 */
function reviewed(draft: string | null, needsHuman = false): Call {
  return { name: "submitReviewedDraft", input: { draft, canDeliver: draft !== null, needsHuman } };
}

/** 按用例提供的回执模拟模型，按需留存出站正文供权限检查。 */
function scriptedMerchant(script: Call[], requests?: string[]): Promise<B2Merchant> {
  return setupB2Baseline(
    /** 每次 SDK 请求只消耗一条回执，额外请求按供应商故障处理。 */
    (body: string): Call | null => {
      requests?.push(body);
      return script.shift() ?? null;
    },
  );
}

/** 以到店反馈或平台原评创建任务，可选登记一份已实际使用的历史回复。 */
function feedbackTask(
  owner: string, shop: ShopConfig, text: string, platform?: B2ImportRow["platform"], reply?: string,
): B2Task {
  const shopId = shop.merchant.id;
  const feedbackId = platform ? importB2Reviews(owner, shopId, [{ text, platform, score: 5 }]).feedbackId : randomUUID();
  if (!feedbackId) throw new Error("未保存合成评价");
  if (!platform) recordVisit(shop.cards[0].cardId, feedbackId, { text, score: 5, itemId: null, tagIds: [] });
  const task = createB2Task(owner, { shopId, mode: "feedback", feedbackId });
  if (!reply) return task;
  const saved = patchB2Task(owner, task.id, { action: "save_draft", revision: task.revision, draft: reply });
  return patchB2Task(owner, task.id, { action: "mark_replied", revision: saved.revision, draftVersion: saved.draftVersion });
}

/** 只在一次真实改写请求期间观察 SQLite 语句和结果，保留底层连接、绑定参数与事务行为。 */
async function observeReads(cookie: string, task: B2Task, message: string): Promise<{ sql: string; rows: string }> {
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  const single = vi.spyOn(StatementSync.prototype, "get");
  const many = vi.spyOn(StatementSync.prototype, "all");
  try {
    const { id, revision } = task;
    const command: B2SendMessage = { action: "revise", revision, message };
    const response = await send(b2Post(cookie, "tasks/" + id + "/messages", command), { params: Promise.resolve({ id }) });
    expect(response.status, await response.text()).toBe(200);
    return { sql: prepare.mock.calls.flat().join("\n"), rows: JSON.stringify([single.mock.results, many.mock.results]) };
  } finally {
    many.mockRestore();
    single.mockRestore();
    prepare.mockRestore();
  }
}

it("店内手输按需取资料，平台只取同店同平台样例，其他顾客原话不进入审校",
  /** 同一批干扰数据覆盖直接交稿、店内工具和平台工具，联合核对读取范围与供应商实际收到的材料。 */
  async (): Promise<void> => {
    const script: Call[] = [], requests: string[] = [];
    const { owner, cookie } = await scriptedMerchant(script, requests);
    const other = await registerB2Merchant("b2-neighbor");
    const shop = openB2Shop(owner, "合成绿萝店");
    const voice = "像当班店长一样简短。", example = "中意这口就好，下回见！", contact = "南门迎宾台留言簿";
    saveB2Preferences(owner, {
      shopId: shop.merchant.id, version: 0, autoDraft: false, voice, examples: [example], contact, policy: "旧版私有处置政策",
    });
    const related = "窗边能看见白色风车。", internalReply = "坐得舒心我们就高兴。", publicReply = "春天再来看看花吧。";
    feedbackTask(owner, shop, related, undefined, internalReply);
    feedbackTask(owner, shop, "同平台顾客原文暗号紫苑。", "meituan", publicReply);
    feedbackTask(owner, shop, "异平台原文暗号海棠。", "dianping", "异平台回复暗号石榴。");
    for (const [merchant, store] of [[owner, openB2Shop(owner, "另一家店")], [other.owner, openB2Shop(other.owner)]] as const) {
      const marker = merchant === owner ? "异店暗号" : "异账号暗号";
      saveB2Preferences(merchant, {
        shopId: store.merchant.id, version: 0, autoDraft: false,
        voice: marker + "语气", examples: [marker + "样例"], contact: marker + "接待处",
      });
      feedbackTask(merchant, store, "窗边" + marker, undefined, marker + "私下回复");
      feedbackTask(merchant, store, marker + "平台原文", "meituan", marker + "公开回复");
    }
    const internal = feedbackTask(owner, shop, "窗边的座位挺舒服。");
    const platform = feedbackTask(owner, shop, "窗边的花开得很好。", "meituan");
    const forbidden = /异店暗号|异账号暗号|异平台(?:原文|回复)暗号|原文暗号紫苑|旧版私有处置政策/;
    const historySql = /\$\.(?:repliedDraft|approvedVersion)\b/i;
    const relatedSql = /\bvisit\s*(?:<>|!=)/i;
    const message = "请带上店里配置的联系途径。";
    const final = "谢谢你喜欢靠窗的位置。";

    // 有权限且有匹配数据，直接交稿时仍只读取当前反馈和本轮必要材料。
    script.push(candidate, reviewed(final));
    const direct = await observeReads(cookie, internal, message);
    expect(direct.sql).toContain("store_feedback");
    expect(direct.sql).not.toMatch(relatedSql);
    expect(direct.sql).not.toMatch(historySql);
    expect(direct.rows).toContain(internal.review.text);
    const directCalls = requests.splice(0);
    expect(directCalls).toHaveLength(2);
    expect(outbound(directCalls[0]).tools.has("findRelatedFeedback")).toBe(true);
    expect(outbound(directCalls[1]).input).not.toHaveProperty("feedbackSearches");
    for (const value of [related, internalReply, publicReply, example, contact]) {
      expect(direct.rows).not.toContain(value);
      expect(directCalls.join("")).not.toContain(value);
    }

    // 同一任务主动查询资料，审校可看公开简介、口吻与查询范围，其他顾客原文仅供起草。
    const examples = { name: "getReplyExamples", input: { limit: 4 } };
    script.push(examples, { name: "getStoreReplyContext", input: { fields: ["profile"] } },
      { name: "findRelatedFeedback", input: { terms: ["窗边"], limit: 3 } }, candidate, reviewed(final));
    const requested = await observeReads(cookie, getB2Task(owner, internal.id), message);
    expect(requested.sql).toMatch(relatedSql);
    expect(requested.sql).toMatch(historySql);
    const localCalls = requests.splice(0);
    expect(localCalls).toHaveLength(5);
    const initial = outbound(localCalls[0]), continued = outbound(localCalls[3]), checked = outbound(localCalls[4]);
    expect(initial.input).toMatchObject({ voice, hasMerchantExamples: true, originalDraft: final });
    for (const value of [internalReply, example, shop.merchant.name, related]) {
      expect(requested.rows).toContain(value);
      expect(localCalls[0]).not.toContain(value);
      expect(JSON.stringify(continued.receipts)).toContain(value);
    }
    expect(checked.input.storeContexts).toMatchObject([{ profile: { name: shop.merchant.name } }]);
    expect(checked.input.styleExamples).toMatchObject([{ text: example }, { text: internalReply }]);
    expect(checked.input.feedbackSearches).toEqual([
      { terms: ["窗边"], scanned: 1, matched: 1, returned: 1, hasMore: false, truncated: false },
    ]);
    expect(localCalls[4]).not.toContain(related);
    for (const value of [contact, publicReply]) expect(requested.rows + localCalls.join("")).not.toContain(value);

    script.push(examples, candidate, reviewed("谢谢你留意窗边的花。"));
    const external = await observeReads(cookie, platform, "参考店内定下的口吻，简短一点。");
    expect(external.sql).not.toMatch(relatedSql);
    expect(external.sql).toMatch(historySql);
    expect(requests).toHaveLength(3);
    const [opening, withExamples, approval] = requests.map(outbound);
    expect(opening.tools.has("findRelatedFeedback")).toBe(false);
    expect(approval.input.styleExamples).toMatchObject([{ text: example }, { text: publicReply }]);
    for (const value of [example, publicReply]) {
      expect(external.rows).toContain(value);
      expect(requests[0]).not.toContain(value);
      expect(JSON.stringify(withExamples.receipts)).toContain(value);
    }
    for (const value of [related, internalReply, contact]) expect(external.rows + requests.join("")).not.toContain(value);
    for (const rows of [direct.rows, requested.rows, external.rows, ...directCalls, ...localCalls, ...requests]) {
      expect(rows).not.toMatch(forbidden);
    }
  },
);

it("商家本轮提供的渠道经请求原话进入审校，区分原评、口吻样例和存量渠道",
  /** 仅模拟候选误用样例与审校纠正，核对权限、自由文本来源和实际落库的消息。 */
  async (): Promise<void> => {
    const priorContact = "合成存量渠道紫藤台", currentContact = "南门青松留言簿";
    const original = "等了很久，取餐号 TEST-CUSTOMER。";
    const example = "谢谢您提醒我们，之前的单号 TEST-HISTORY 已登记。";
    const message = "需要您后续反馈的话，请在回复里写明可以使用" + currentContact + "。内部记录 TEST-STAFF 不要公开。";
    const draft = "让您等了这么久，真不好意思。如有其他想告诉我们的，欢迎写在南门青松留言簿上。";
    const requests: string[] = [];
    const { owner, cookie } = await scriptedMerchant([
      { name: "getReplyExamples", input: { limit: 1 } },
      { name: "submitReply", input: { draft: example } },
      reviewed(draft),
    ], requests);
    const shop = openB2Shop(owner);
    saveB2Preferences(owner, {
      shopId: shop.merchant.id, version: 0, autoDraft: false, voice: "", examples: [], contact: priorContact,
    });
    feedbackTask(owner, shop, "历史原评 TEST-OTHER。", undefined, example);
    const task = feedbackTask(owner, shop, original);
    const { rows } = await observeReads(cookie, task, message);
    expect(rows + requests.join("")).not.toContain(priorContact);
    expect(requests.join("")).not.toContain("TEST-OTHER");
    const [first, continued, review] = requests.map(outbound);
    expect(first.input).toMatchObject({
      hasMerchantExamples: false, review: { text: original }, merchantConversation: { currentInput: message },
    });
    expect(requests[0]).not.toContain("TEST-HISTORY");
    expect(continued.receipts).toEqual([[{ source: "replied", text: example }]]);
    expect(review.input).toMatchObject({
      candidateDraft: example, styleExamples: [{ source: "replied", text: example }],
      review: { text: original }, merchantConversation: { currentInput: message },
    });
    const saved = getB2Task(owner, task.id);
    expect(saved.draft).toBe(draft);
    expect(saved.draft).toContain(currentContact);
    expect(saved.draft + saved.replyNote).not.toContain("TEST-");
  });

it("候选夹带旧分析或补问时停止生成，已采用的快照与旧稿保持不变",
  /** 真实提交旧版协议，确认 SDK 拒绝该候选后没有后续审校或候选写回。 */
  async (): Promise<void> => {
    const requests: string[] = [];
    const { owner, cookie } = await scriptedMerchant([
      { name: "submitReply", input: { draft: "未经审校的新稿。", analysis: null, questions: [] } },
    ], requests);
    const task = feedbackTask(owner, openB2Shop(owner), "窗边有阳光，挺舒服的。");
    const { id, shopId } = task;
    const saved = patchB2Task(owner, id, { action: "save_draft", revision: task.revision, draft: "谢谢你喜欢窗边的阳光。" });
    const adopted = await review(b2Post(cookie, "review", {
      shopId, action: "adopt", scope: "single", items: [{ id, revision: saved.revision, draftVersion: saved.draftVersion }],
    }));
    expect(adopted.status).toBe(200);
    const before = getB2Task(owner, id);
    const response = await send(b2Post(cookie, "tasks/" + id + "/messages", {
      action: "revise", revision: before.revision, shortcut: "shorten",
    }), { params: Promise.resolve({ id }) });
    const failure = new B2GenerationError("invalid_reply");
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: failure.message });
    expect(requests).toHaveLength(1);
    const failed = getB2Task(owner, id);
    expect(failed).toMatchObject({
      draft: saved.draft, draftVersion: saved.draftVersion, decision: before.decision, run: null, runError: failure.message,
    });
    expect(JSON.stringify(failed)).not.toContain("未经审校的新稿。");
  },
);

it.each([
  ["审校拒稿", reviewed(null), "review_rejected"],
  ["审校遗漏核实判定", { name: "submitReviewedDraft", input: { canDeliver: true, draft: "漏标的新稿。" } }, "invalid_reply"],
  ["拒稿仍附正文", { name: "submitReviewedDraft", input: { canDeliver: false, needsHuman: true, draft: "矛盾的新稿。" } }, "invalid_reply"],
] as const)("单条平台改写只允许本店经营者操作，%s保留旧稿，重试仅写入审校稿",
  /** 平台编号和店内资料在所有外发请求中均不可见。 */
  async (_reason: string, deniedReview: Call, code: B2GenerationError["code"]): Promise<void> => {
    const final = "找座位让你等了，真不好意思。";
    const script = [candidate, deniedReview, candidate, reviewed(final)];
    const requests: string[] = [];
    const { owner, cookie } = await scriptedMerchant(script, requests);
    const other = await registerB2Merchant("b2-other");
    const shop = openB2Shop(owner);
    const shopId = shop.merchant.id;
    recordVisit(shop.cards[0].cardId, randomUUID(), { text: "店内专属暗号青瓷", score: 5, itemId: null, tagIds: [] });
    const imported = importB2Reviews(owner, shopId, [{
      platform: "meituan", score: null, text: "等了好久才有座位。", platformReviewId: "private-platform-ref",
      platformShopId: "private-shop-ref", originalUrl: "https://i.meituan.com/review/private-platform-ref",
    }]);
    expect(await advanceB2Draft()).toBe(false);
    const task = createB2Task(owner, { shopId, mode: "feedback", feedbackId: imported.feedbackId });
    const { id } = task;
    const saved = patchB2Task(owner, id, { action: "save_draft", revision: task.revision, draft: "让您等了。" });
    const path = "tasks/" + id + "/messages";
    const context = { params: Promise.resolve({ id }) };
    const input = { action: "revise", revision: saved.revision, message: "把称呼改成你。" };
    expect((await send(b2Post("", path, input), context)).status).toBe(401);
    expect((await send(b2Post(other.cookie, path, input), context)).status).toBe(404);
    const foreign = b2Post(cookie, path, input);
    foreign.headers.set("origin", "https://other.invalid");
    expect((await send(foreign, context)).status).toBe(403);
    expect(requests).toHaveLength(0);

    const denied = await send(b2Post(cookie, path, input), context);
    const failure = new B2GenerationError(code);
    expect(denied.status).toBe(502);
    expect(await denied.json()).toMatchObject({ error: failure.message });
    const failed = getB2Task(owner, id);
    expect(failed).toMatchObject({ draft: saved.draft, draftVersion: saved.draftVersion, run: null, runError: failure.message });
    if (!failed.request || !("messageId" in failed.request)) throw new Error("失败时应保留本轮商家消息引用");
    const { messageId, id: requestId } = failed.request;
    expect(failed.messages).toContainEqual(expect.objectContaining({ id: messageId, role: "user", source: "merchant", content: input.message }));
    expect(b2CanBatch(failed)).toBe(false);

    const retry: B2SendMessage = { action: "retry", revision: failed.revision, requestId };
    expect((await send(b2Post(cookie, path, { ...retry, requestId: randomUUID() }), context)).status).toBe(409);
    expect(requests).toHaveLength(2);
    const [first, second] = await Promise.all([send(b2Post(cookie, path, retry), context), send(b2Post(cookie, path, retry), context)]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const delivered = getB2Task(owner, id);
    expect(delivered).toMatchObject({
      draft: final, draftVersion: saved.draftVersion + 1, runError: null, decision: null, manuallyRepliedAt: null,
      replyNote: "", questions: [], analysis: null,
    });
    expect(b2CanBatch(delivered)).toBe(true);
    expect(delivered.request).toBeNull();
    const merchant = delivered.messages.filter(/** 重试与双击不应重复写入原话。 */ (item: B2Message): boolean => item.role === "user");
    expect(merchant).toMatchObject([{ id: messageId, content: input.message }]);
    expect(script).toHaveLength(0);
    expect(requests).toHaveLength(4);
    for (const body of requests) {
      const request = outbound(body);
      expect(request.input.review).toMatchObject({ text: task.review.text, sourceKind: "platform_review", score: null });
      expect(request.input.originalDraft).toBe(saved.draft);
      expect(request.input.merchantConversation).toEqual({ action: "revise", currentInput: input.message, history: [] });
      expect(request.tools.has("findRelatedFeedback")).toBe(false);
      for (const key of [id, shopId, task.review.id, messageId, requestId]) expect(body).not.toContain(key);
      expect(body).not.toMatch(/店内专属暗号青瓷|private-platform-ref|private-shop-ref|i\.meituan\.com/);
    }
  },
);

it("候选省略预订或承诺争议时，审校仍收到原评和事实，可交付并要求逐条核实",
  /** 用受控审校回执验证资料、写回与批量资格，不将回环结果当作真实模型的识别率。 */
  async (): Promise<void> => {
    const samples = [...b2ReplySamples, ...b2ReplyPairs].filter(
      /** 各取一个争议和一个相近普通评价，避免用关键词代替审校。 */ (sample: B2ReplySample): boolean =>
        ["fact-disputed", "risk-promise", "booking-ordinary", "seat-ordinary"].includes(sample.id),
    );
    expect(samples).toHaveLength(4);
    const script: Call[] = [], requests: string[] = [];
    const { owner, cookie } = await scriptedMerchant(script, requests);
    const proposed = { draft: "谢谢您告诉我们这次的情况。", message: "这条回复可直接使用。" };
    const final = "这次没能让您满意，实在抱歉。";
    for (const sample of samples) {
      const { taskId: id, command } = prepareTask(owner, sample);
      script.push({ name: "submitReply", input: proposed }, reviewed(final, sample.needsHuman));
      const response = await send(b2Post(cookie, "tasks/" + id + "/messages", command), { params: Promise.resolve({ id }) });
      expect(response.status, sample.id).toBe(200);
      expect(requests).toHaveLength(2);
      expect(requests.join("")).not.toContain(sample.check);
      const [opening, checked] = requests.splice(0).map(outbound);
      expect(checked.input).toEqual({ ...opening.input, candidateDraft: proposed.draft, candidateMessage: proposed.message });
      expect(checked.input.review).toMatchObject({ text: sample.text, score: sample.score });
      expect(checked.input.facts).toEqual(sample.verifiedFacts ? { verifiedFacts: sample.verifiedFacts } : {});
      expect(checked.input).not.toHaveProperty("needsHuman");
      expect([...checked.tools.keys()]).toEqual(["submitReviewedDraft"]);

      const task = getB2Task(owner, id);
      const { shopId, revision, draftVersion } = task;
      expect(task).toMatchObject({ draft: final, reviewedDraft: { revision, draftVersion, fields: [] }, decision: null });
      expect(b2ContentRisk(task.review.text, task.draft)).toBeNull();
      expect(!!task.analysis?.needsHuman).toBe(sample.needsHuman);
      expect(b2TaskRisk(task)).toBe(sample.needsHuman ? "human_review" : null);
      expect(b2CanBatch(task)).toBe(!sample.needsHuman);
      // 两种决定均应拦截需要核实的样本，两个普通对照分别走通采用和跳过。
      const actions = sample.needsHuman ? ["adopt", "skip"] : [sample.pair === "booking" ? "adopt" : "skip"];
      for (const action of actions) {
        const result = await review(b2Post(cookie, "review", {
          shopId, scope: "batch", action, items: [{ id, revision, draftVersion }],
        }));
        expect(result.status, sample.id).toBe(sample.needsHuman ? 409 : 200);
        const saved = getB2Task(owner, id);
        if (sample.needsHuman) expect(saved).toEqual(task);
        else expect(saved.decision).toMatchObject({ kind: action, draftVersion, draft: final });
      }
    }
  },
);

it("只保存审校说明，同文交付保留草稿版本，模型判定无需核实也不能解除原评风险",
  /** 对照候选和审校的正文及说明，再从真实批量审核入口验证核实限制。 */
  async (): Promise<void> => {
    const draft = "打包盒破了，给你添麻烦了。";
    const note = "退款是顾客的诉求，无法据此确认商家已经同意。";
    const { owner, cookie } = await scriptedMerchant([
      { name: "submitReply", input: { draft: "马上为你退款。", message: "候选说明不应展示。" } },
      { name: "submitReviewedDraft", input: { canDeliver: true, needsHuman: false, draft, message: note } },
    ]);
    const task = feedbackTask(owner, openB2Shop(owner), "打包盒破了，我要退款。");
    const { id, shopId } = task;
    const saved = patchB2Task(owner, id, { action: "save_draft", revision: task.revision, draft });
    expect(saved.reviewedDraft ?? null).toBeNull();
    const message = "帮我核对这条回复，为什么不能写已经同意退款？";
    const response = await send(b2Post(cookie, "tasks/" + id + "/messages", {
      action: "revise", revision: saved.revision, message,
    }), { params: Promise.resolve({ id }) });
    expect(response.status).toBe(200);
    const delivered = getB2Task(owner, id);
    expect(delivered).toMatchObject({
      draft, draftVersion: saved.draftVersion, replyNote: note, analysis: null, questions: [],
      reviewedDraft: { revision: delivered.revision, draftVersion: saved.draftVersion, fields: [] },
      messages: [{ role: "user", content: message }, { role: "assistant", content: note }],
    });
    expect(delivered.revision).toBeGreaterThan(saved.revision);
    expect(b2CanBatch(delivered)).toBe(false);
    const blocked = await review(b2Post(cookie, "review", {
      shopId, action: "adopt", scope: "batch", items: [{ id, revision: delivered.revision, draftVersion: delivered.draftVersion }],
    }));
    expect(blocked.status).toBe(409);
    expect(getB2Task(owner, id).decision).toBeNull();
  },
);

it("详情手删地址后按保存稿缩短和重试，另一窗口手改后迟到的审校不能覆盖新稿或恢复批量资格",
  /** 同一条评价贯穿两阶段出站、版本变更和批量决定，按钮和重试都不增加商家发言。 */
  async (): Promise<void> => {
    const address = "合成路十七号", manual = "您喜欢窗边的座位，我们也开心！";
    const late = reviewed("谢谢喜欢，欢迎再来！");
    const script: Call[] = [], requests: string[] = [];
    const { owner, cookie } = await setupB2Baseline(
      /** 审校请求抵达后，另一窗口按在途任务版本保存新稿，再让回环供应商返回合法的旧结果。 */
      (body: string): Call | null => {
        requests.push(body);
        const reply = script.shift();
        if (reply === late) {
          const running = getB2Task(owner, id);
          patchB2Task(owner, id, { action: "save_draft", revision: running.revision, draft: manual });
        }
        return reply ?? null;
      },
    );
    const shop = openB2Shop(owner);
    saveShop(owner, shop.merchant.id, { ...shop, merchant: { ...shop.merchant, address } });
    const initial = feedbackTask(owner, shop, "喜欢这里的窗边座位。");
    const { id, shopId } = initial;
    /** 提交真实详情请求，核对两阶段实际看到的素材、候选及响应，再返回独立回读的任务。 */
    async function apply(
      command: B2SendMessage, reply: Call, expected: B2ReplyMaterials["merchantConversation"], status: number = 200,
    ): Promise<B2Task> {
      const before = getB2Task(owner, id);
      script.push(candidate, reply);
      const count = script.length;
      const response = await send(b2Post(cookie, "tasks/" + id + "/messages", command), { params: Promise.resolve({ id }) });
      expect(response.status).toBe(status);
      expect(requests).toHaveLength(count);
      if (expected.shortcut) expect(requests.join("")).not.toContain(address);
      const calls = requests.splice(0).map(outbound);
      const drafting = calls[0], checking = calls[count - 1];
      for (const call of calls) {
        expect(call.input.review).toMatchObject({ text: initial.review.text });
        expect(call.input.originalDraft).toBe(before.draft || undefined);
        expect(call.input.merchantConversation).toEqual(expected);
      }
      expect(drafting.tools.has("findRelatedFeedback")).toBe("currentInput" in expected);
      expect([...checking.tools.keys()]).toEqual(["submitReviewedDraft"]);
      expect(checking.input.candidateDraft).toBe(candidate.input.draft);
      if (count === 3) {
        expect(calls[1].receipts).toMatchObject([{ profile: { address } }]);
        expect(checking.input.storeContexts).toEqual(calls[1].receipts);
      }
      const task = getB2Task(owner, id);
      expect(await response.json()).toMatchObject({ task });
      expect(task.revision).toBe(before.revision + 2);
      return task;
    }

    const first = await apply({ action: "draft", revision: initial.revision }, reviewed("谢谢您喜欢这里。"),
      { action: "draft", history: [] });
    expect(first).toMatchObject({
      messages: [], draft: "谢谢您喜欢这里。", draftVersion: 1, reviewedDraft: { revision: first.revision, draftVersion: 1, fields: [] },
    });
    const message = "请保留窗边座位。";
    const edited = "谢谢您喜欢我们的窗边座位，欢迎下次再来！";
    const withAddress = edited + "我们在" + address + "。";
    script.push({ name: "getStoreReplyContext", input: { fields: ["profile"] } });
    const revised = await apply({ action: "revise", revision: first.revision, message }, reviewed(withAddress),
      { action: "revise", history: [], currentInput: message });
    expect(revised).toMatchObject({
      draft: withAddress, draftVersion: 2, reviewedDraft: { revision: revised.revision, draftVersion: 2, fields: ["profile"] },
    });
    const saved = patchB2Task(owner, id, { action: "save_draft", revision: revised.revision, draft: edited });
    expect(saved).toMatchObject({ draft: edited, revision: revised.revision + 1, draftVersion: 3, reviewedDraft: null });

    const shorten: B2ReplyMaterials["merchantConversation"] = { action: "revise", shortcut: "shorten", history: [message] };
    const failed = await apply({ action: "revise", revision: saved.revision, shortcut: "shorten" }, reviewed(null), shorten, 502);
    expect(failed).toMatchObject({
      draft: edited, draftVersion: 3, reviewedDraft: null, request: { action: "revise", shortcut: "shorten" },
      runError: new B2GenerationError("review_rejected").message,
    });
    if (!failed.request) throw new Error("快捷改写失败时应保留可重试的操作");
    const draft = "谢谢喜欢窗边座位。";
    const shorter = await apply({ action: "retry", revision: failed.revision, requestId: failed.request.id }, reviewed(draft), shorten);
    expect(shorter).toMatchObject({
      draft, draftVersion: 4, reviewedDraft: { revision: shorter.revision, draftVersion: 4, fields: [] }, request: null, runError: null,
    });
    const adopted = await review(b2Post(cookie, "review", {
      shopId, scope: "batch", action: "adopt", items: [{ id, revision: shorter.revision, draftVersion: shorter.draftVersion }],
    }));
    expect(adopted.status).toBe(200);
    const approved = getB2Task(owner, id);
    expect(approved).toMatchObject({
      revision: shorter.revision + 1, decision: { kind: "adopt", draft, draftVersion: 4 },
      reviewedDraft: { revision: approved.revision, draftVersion: 4, fields: [] },
    });

    const rephrased = await apply({ action: "revise", revision: approved.revision, shortcut: "rephrase" },
      reviewed("窗边座位合你心意就好。"), { action: "revise", shortcut: "rephrase", history: [message] });
    expect(rephrased).toMatchObject({
      draft: "窗边座位合你心意就好。", draftVersion: 5, decision: null, request: null,
      reviewedDraft: { revision: rephrased.revision, draftVersion: 5, fields: [] },
    });
    const final = await apply({ action: "revise", revision: rephrased.revision, shortcut: "shorten" }, late, shorten, 409);
    expect(final).toMatchObject({
      draft: manual, draftVersion: 6, reviewedDraft: null, decision: null, request: null, run: null, runError: null,
    });
    expect(final.messages.filter(/** 仅统计真实输入。 */ (entry: B2Message): boolean => entry.role === "user"))
      .toMatchObject([{ content: message, source: "merchant" }]);
    for (const action of ["adopt", "skip"]) {
      const blocked = await review(b2Post(cookie, "review", {
        shopId, scope: "batch", action, items: [{ id, revision: final.revision, draftVersion: final.draftVersion }],
      }));
      expect(blocked.status).toBe(409);
      expect(getB2Task(owner, id)).toEqual(final);
    }
  },
);

it("后台缺少密钥时保留一次失败记录，不访问模型也不排队重试",
  /** 真实入队并推进一次，核对运行日志和任务终态。 */
  async (): Promise<void> => {
    const requests: string[] = [];
    const { owner } = await scriptedMerchant([], requests);
    vi.stubEnv("B2_LLM_API_KEY", "");
    const shop = openB2Shop(owner);
    recordVisit(shop.cards[0].cardId, randomUUID(), { score: 2, text: "等了很久。", itemId: null, tagIds: [] });
    const warn = vi.spyOn(console, "warn");
    try {
      expect(await advanceB2Draft()).toBe(true);
      expect(requests).toHaveLength(0);
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.parse(z.string().parse(warn.mock.calls[0][1]))).toMatchObject({
        entry: "auto", attempt: 1, queueWaitMs: expect.any(Number), outcome: "model_not_configured", calls: [],
      });
      const [task] = getB2Workspace(owner, shop.merchant.id).tasks;
      expect(task).toMatchObject({ automation: null, run: null, draft: "", runError: expect.any(String) });
    } finally {
      warn.mockRestore();
    }
  });

it("后台模型请求资料时租约到期，旧执行者不能发出续答或审校请求",
  /** 仅推进业务时钟，回环 HTTP 与 SDK 使用真实异步流程，重领后才能重新交稿。 */
  async (): Promise<void> => {
    const final = "耽误你点单了，很抱歉。";
    const script = [{ name: "getStoreReplyContext", input: { fields: ["profile"] } }, candidate, reviewed(final)];
    const { owner } = await setupB2Baseline(
      /** 在首个响应到达之前让队列到期，此时尚未发生重领。 */
      (): Call | null => {
        if (script.length === 3) vi.setSystemTime(Date.now() + B2_RUN_LEASE_MS);
        return script.shift() ?? null;
      },
    );
    const shop = openB2Shop(owner);
    const shopId = shop.merchant.id;
    const feedbackId = randomUUID();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      recordVisit(shop.cards[0].cardId, feedbackId, { score: 2, text: "点菜等了很久。", itemId: null, tagIds: [] });
      const task = createB2Task(owner, { shopId, mode: "feedback", feedbackId });
      expect(await advanceB2Draft()).toBe(true);
      expect(script).toHaveLength(2);
      expect(getB2Task(owner, task.id)).toMatchObject({
        draft: "", automation: { attempts: 1 }, runError: null, messages: [],
      });
      expect(await advanceB2Draft()).toBe(true);
      expect(script).toHaveLength(0);
      expect(getB2Task(owner, task.id)).toMatchObject({ draft: final, draftVersion: 1, run: null, automation: null });
    } finally {
      vi.useRealTimers();
    }
  },
);

it("到店反馈重复提交只自动起草一次，同店工具回填后审校可独立阻止批量采用",
  /** 以原文和最终稿都没有本地风险词的争议验证人工核实标记。 */
  async (): Promise<void> => {
    const final = "预订座位的事给你添麻烦了，实在抱歉。";
    const script = [{ name: "getStoreReplyContext", input: { fields: ["profile"] } }, candidate, reviewed(final, true)];
    const requests: string[] = [];
    const { owner, cookie } = await scriptedMerchant(script, requests);
    const shop = openB2Shop(owner, "青禾南店");
    openB2Shop(owner, "未授权北店");
    const shopId = shop.merchant.id;
    const visit = randomUUID();
    const feedback = { text: "我订了包间，但到店说只订了大厅座位。", score: 1, itemId: null, tagIds: [] };
    recordVisit(shop.cards[0].cardId, visit, feedback);
    recordVisit(shop.cards[0].cardId, visit, feedback);
    expect(await advanceB2Draft()).toBe(true);
    recordVisit(shop.cards[0].cardId, visit, feedback);
    expect(await advanceB2Draft()).toBe(false);
    expect(script).toHaveLength(0);
    const calls = requests.map(outbound);
    for (const call of calls) {
      expect(call.input.merchantConversation).toEqual({ action: "draft", history: [] });
      expect(call.tools.has("findRelatedFeedback")).toBe(false);
    }
    expect(calls[1].receipts).toMatchObject([{ profile: { name: shop.merchant.name } }]);
    expect(calls[2].input.storeContexts).toMatchObject([{ profile: { name: shop.merchant.name } }]);
    expect(requests.join("")).not.toContain("未授权北店");
    const task = createB2Task(owner, { shopId, mode: "feedback", feedbackId: visit });
    expect(task).toMatchObject({ draft: final, questions: [], replyNote: "", automation: null, messages: [] });
    expect(task.analysis).toEqual({
      needsHuman: true, summary: "", topics: [], usedSources: [], missingFacts: [], suggestedActions: [],
    });
    const { id, revision, draftVersion } = task;
    expect(task.reviewedDraft).toEqual({ revision, draftVersion, fields: ["profile"] });
    expect(b2CanBatch(task)).toBe(false);
    const blocked = await review(b2Post(cookie, "review", {
      shopId, action: "adopt", scope: "batch", items: [{ id, revision, draftVersion }],
    }));
    expect(blocked.status).toBe(409);
    expect(getB2Task(owner, id).decision).toBeNull();
  },
);

it("同店满页批次经后台逐条交付，拒稿项可重试，旧批次结果和其他草稿不变",
  /** 显式推进执行器，计时包含排队写入和逐条落库，不包含进程扫描等待。 */
  async (): Promise<void> => {
    const script: Call[] = [];
    const final = "谢谢你喜欢这里的座位。";
    const requests: string[] = [];
    const { owner, cookie } = await scriptedMerchant(script, requests);
    const shop = openB2Shop(owner);
    const shopId = shop.merchant.id;
    const items = [];
    for (let index = 0; index < B2_PAGE_SIZE; index++) {
      const feedbackId = randomUUID();
      recordVisit(shop.cards[0].cardId, feedbackId, { score: 5, text: "座位挺舒服的。", itemId: null, tagIds: [] });
      items.push({ feedbackId });
      script.push(candidate, reviewed(index === 0 ? null : final));
    }
    const started = performance.now();
    const response = await batch(b2Post(cookie, "batch", { shopId, action: "draft", items }));
    expect(response.status).toBe(200);
    const { batchId } = z.object({ batchId: z.uuid() }).parse(await response.json());
    for (let index = 0; index < items.length; index++) expect(await advanceB2Draft()).toBe(true);
    const progress = getB2BatchProgress(owner, { shopId, batchId });
    console.info("[B2] 回环批次", { total: progress.total, ready: progress.ready, durationMs: Math.round(performance.now() - started) });
    expect(progress).toMatchObject({ ready: B2_PAGE_SIZE - 1, failed: 1, queued: 0, running: 0 });
    expect(progress.retryItems).toHaveLength(1);
    expect(script).toHaveLength(0);

    script.push(candidate, reviewed(final));
    const retry = await batch(b2Post(cookie, "batch", { shopId, action: "draft", items: progress.retryItems }));
    expect(retry.status).toBe(200);
    expect(await advanceB2Draft()).toBe(true);
    expect(await advanceB2Draft()).toBe(false);
    expect(script).toHaveLength(0);
    for (const request of requests) expect(outbound(request).tools.has("findRelatedFeedback")).toBe(false);
    expect(getB2BatchProgress(owner, { shopId, batchId })).toMatchObject({ ready: progress.ready, failed: 1 });
    const tasks = getB2Workspace(owner, shopId).tasks;
    expect(tasks).toHaveLength(B2_PAGE_SIZE);
    for (const task of tasks) {
      expect(task).toMatchObject({
        draft: final, draftVersion: 1, reviewedDraft: { revision: task.revision, draftVersion: 1, fields: [] },
        decision: null, manuallyRepliedAt: null,
      });
    }
  },
  15000,
);

it("运行日志分别保留起草、续答及审校用量，隐去原评、说明和伪造工具名",
  /** 只在本例注入计量协议样本，区分未报告、确认为零和真实缓存命中三种情况。 */
  async (): Promise<void> => {
    const secret = "非公开材料标记";
    const script: Call[] = [
      { name: "getStoreReplyContext", input: { fields: ["items"], terms: [secret] } },
      candidate, reviewed("谢谢您喜欢。" + secret), { name: secret, input: {} },
    ];
    const { owner, cookie } = await scriptedMerchant(script);
    const shop = openB2Shop(owner);
    const task = feedbackTask(owner, shop, secret + "原评，重复扣款了。");
    const info = vi.spyOn(console, "info");
    const warn = vi.spyOn(console, "warn");
    const sendRequest = globalThis.fetch;
    const reports = [undefined, 0, 12];
    /** 复用真实回环请求，仅为两个回执补齐受控的供应商计量字段。 */
    const withUsage: typeof fetch = async (
      input: Parameters<typeof fetch>[0], init?: RequestInit,
    ): Promise<Response> => {
      const response = await sendRequest(input, init);
      const cached = reports.shift();
      if (cached === undefined) return response;
      const body = z.looseObject({}).parse(await response.json());
      return Response.json({ ...body, usage: {
        prompt_tokens: 31, completion_tokens: 6, total_tokens: 37, prompt_tokens_details: { cached_tokens: cached },
      } });
    };
    vi.stubGlobal("fetch", withUsage);
    try {
      const path = "tasks/" + task.id + "/messages";
      const command = { action: "revise", revision: task.revision, message: secret + "补充要求" };
      const context = { params: Promise.resolve({ id: task.id }) };
      expect((await send(b2Post(cookie, path, command), context)).status).toBe(200);
      expect(info).toHaveBeenCalledOnce();
      const record = JSON.parse(z.string().parse(info.mock.calls[0][1]));
      expect(record).toMatchObject({
        entry: "detail", outcome: "delivered", requiresVerification: true, requestId: expect.any(String), runId: expect.any(String),
        calls: [
          { phase: "draft", tools: ["getStoreReplyContext"], input: null, output: null, cached: null },
          { phase: "draft", tools: ["submitReply"], input: 31, output: 6, cached: 0 },
          { phase: "review", tools: ["submitReviewedDraft"], input: 31, output: 6, cached: 12 },
        ],
      });
      const next = { ...command, revision: getB2Task(owner, task.id).revision };
      expect((await send(b2Post(cookie, path, next), context)).status).toBe(502);
      expect(warn).toHaveBeenCalledOnce();
      const failure = JSON.parse(z.string().parse(warn.mock.calls[0][1]));
      expect(failure).toMatchObject({ outcome: "invalid_reply", calls: [{ phase: "draft", tools: ["invalid"] }] });
      expect(failure).not.toHaveProperty("requiresVerification");
      expect(JSON.stringify([info.mock.calls, warn.mock.calls])).not.toContain(secret);
    } finally {
      vi.unstubAllGlobals();
    }
  });
