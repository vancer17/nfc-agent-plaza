// @vitest-environment node
/**
 * B2 能力对照。以合成反馈和临时 SQLite 检查批量决定、历史资料与读取权限。
 * 批量对照直接注入审校结果，权限对照使用受控回环调用，均不评判真实模型的选择。
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { POST as send } from "@/app/api/b2/tasks/[id]/messages/route";
import { b2BatchState, b2CanBatch, b2ContentRisk, b2TaskRisk, type B2Review, type B2Task } from "@/domain/b2/schema";
import { ShopError } from "@/server/shops/http";
import { b2Post, openB2Shop, setupB2Baseline } from "@/test/b2-baseline";
import { outbound } from "@/test/b2-evaluation-calls";
import { createTask, visit } from "@/test/b2-evaluation-cases";
import type { ToolCall } from "../../../e2e/b2-provider.mjs";
import { b2ReplySamples, type B2ReplySample } from "../../../test/fixtures/b2-reply";
import { applyB2Batch } from "./batch";
import { getB2ServerConfig } from "./config";
import type { FeedbackResult, ReplyExample } from "./context";
import { b2DeliverySchema } from "./delivery";
import { generateB2Reply } from "./generate";
import { claimB2Draft } from "./queue";
import {
  beginB2Run, failB2Run, finishB2Run, getB2GenerationContext, getB2Task, getB2Workspace,
  patchB2Task, reviewB2Tasks, saveB2Preferences,
} from "./repository";

/** 只将业务冲突记为未提交，身份错误、契约错误及数据库故障必须中断评测。 */
function committed(submit: () => void): boolean {
  try {
    submit();
    return true;
  } catch (error) {
    if (error instanceof ShopError && error.status === 409) return false;
    throw error;
  }
}

/** 审校注入与实际持久化标记分别记录，空标记不能用来推断是否经过审校。 */
interface BatchObservation {
  sample: string;
  action: "skip" | "adopt";
  source: "none" | "manual" | "injected";
  injectedNeedsHuman: boolean | null;
  storedNeedsHuman: boolean | null;
  draftVersion: number | null;
  reviewedDraftVersion: number | null;
  localRisk: ReturnType<typeof b2ContentRisk>;
  finalRisk: ReturnType<typeof b2TaskRisk>;
  batchEligible: boolean;
  committed: boolean;
}

/** 仅统计旧版允许整批提交、现需逐条决定的样本，计时不含人工阅读。 */
interface AdditionalSingles {
  skips: number;
  adoptions: number;
  transactionMs: number;
}

/** 取固定题的原评和评分。无稿跳过混选普通项，有稿采用单独提交以定位哪种稿件获准。 */
function observeBatches(owner: string): { batches: BatchObservation[]; additionalSingles: AdditionalSingles } {
  const shop = openB2Shop(owner);
  const shopId = shop.merchant.id;
  saveB2Preferences(owner, { shopId, version: 0, autoDraft: false, voice: "", examples: [] });
  const batches: BatchObservation[] = [];
  const additionalSingles = { skips: 0, adoptions: 0, transactionMs: 0 };
  for (const id of ["short-plain", "risk-refund", "risk-promise", "fact-disputed"]) {
    const sample = b2ReplySamples.find(
      /** 从固定样本中只选中当前原评。 */ (item: B2ReplySample): boolean => item.id === id,
    );
    if (!sample || sample.platform || sample.score === null) throw new Error("找不到店内对照样本 " + id);
    const { text, score } = sample;
    const items = [{ feedbackId: visit(shop, "座位很舒服。", 4) }, { feedbackId: visit(shop, text, score) }];
    const before = getB2Workspace(owner, shopId);
    const pair = before.feedbacks.filter(
      /** 只核对本次提交的两条无稿反馈。 */ (review: B2Review): boolean =>
        review.id === items[0].feedbackId || review.id === items[1].feedbackId,
    );
    expect(pair).toHaveLength(2);
    const canSkip = pair.every(
      /** 每条都具备批量决定资格才能整批跳过。 */ (review: B2Review): boolean => b2BatchState(review) === "adopt",
    );
    const skipped = committed(/** 商家尚未打开详情时按原评编号提交。 */ (): void => {
      applyB2Batch(owner, { shopId, action: "skip", items });
    });
    const after = getB2Workspace(owner, shopId);
    expect(skipped).toBe(false);
    expect(canSkip).toBe(skipped);
    expect(after.historyCount).toBe(before.historyCount);
    expect(after.tasks).toEqual(before.tasks);
    const risk = b2ContentRisk(text);
    if (id === "risk-refund") expect(risk).toBe("payment");
    batches.push({
      sample: id, action: "skip", source: "none", injectedNeedsHuman: null, storedNeedsHuman: null,
      draftVersion: null, reviewedDraftVersion: null, localRisk: risk, finalRisk: risk, batchEligible: canSkip, committed: skipped,
    });
    // 原先混选含风险项时已经要求整批退出，不把这组计作新增负担。
    if (!risk) {
      for (const item of items) {
        const start = performance.now();
        const result = applyB2Batch(owner, { shopId, action: "skip", scope: "single", items: [item] });
        additionalSingles.transactionMs += performance.now() - start;
        expect(result.tasks).toMatchObject([{ draftVersion: 0, draft: "", decision: { kind: "skip" } }]);
        additionalSingles.skips++;
      }
    }

    const draft = "谢谢您告诉我们这次的情况。";
    for (const needsHuman of [null, false, true]) {
      const task = createTask(owner, shop, text, score);
      let ready: B2Task;
      if (needsHuman === null) {
        ready = patchB2Task(owner, task.id, { action: "save_draft", revision: task.revision, draft });
      } else {
        const running = beginB2Run(owner, task.id, { action: "draft", revision: task.revision });
        if (!running.run) throw new Error("未取得起草凭证");
        const result = b2DeliverySchema.parse({ canDeliver: true, needsHuman, draft });
        ready = finishB2Run(owner, task.id, running.run.id, result);
      }
      const { revision, draftVersion } = ready;
      expect(ready.reviewedDraft ?? null).toEqual(needsHuman === null ? null : { revision, draftVersion, fields: [] });
      const selection = { shopId, action: "adopt", items: [{ id: task.id, revision, draftVersion }] };
      const adopted = committed(/** 即使只勾选一条，仍应按批量审核复核。 */ (): void => {
        reviewB2Tasks(owner, { ...selection, scope: "batch" });
      });
      const saved = getB2Task(owner, task.id);
      if (adopted) expect(saved.decision).toMatchObject({ kind: "adopt", draft, draftVersion });
      else expect(saved).toEqual(ready);
      const finalRisk = b2TaskRisk(ready);
      const batchEligible = b2CanBatch(ready);
      expect(!!ready.analysis?.needsHuman).toBe(!!needsHuman);
      expect(finalRisk).toBe(risk ?? (needsHuman ? "human_review" : null));
      expect(batchEligible).toBe(needsHuman === false && !finalRisk);
      expect(adopted).toBe(batchEligible);
      batches.push({
        sample: id, action: "adopt", source: needsHuman === null ? "manual" : "injected",
        injectedNeedsHuman: needsHuman, storedNeedsHuman: ready.analysis?.needsHuman ?? null,
        draftVersion, reviewedDraftVersion: ready.reviewedDraft?.draftVersion ?? null,
        localRisk: b2ContentRisk(text, draft), finalRisk, batchEligible, committed: adopted,
      });
      if (needsHuman === null && !finalRisk) {
        const start = performance.now();
        const result = reviewB2Tasks(owner, { ...selection, scope: "single" });
        additionalSingles.transactionMs += performance.now() - start;
        expect(result).toMatchObject([{ decision: { kind: "adopt", draft, draftVersion } }]);
        additionalSingles.adoptions++;
      }
    }
  }
  additionalSingles.transactionMs = Math.round(additionalSingles.transactionMs);
  return { batches, additionalSingles };
}

/** 检索条件与实际片段同存，不把字面命中解释为投诉。 */
interface HistoryObservation {
  hasMerchantExamples: boolean;
  examples: ReplyExample[];
  matches: ({ terms: string[] } & FeedbackResult)[];
}

/** 同一店内手输请求对照否定、同义和多词命中，并记录没有指定样例时的实际历史来源。 */
function observeHistory(owner: string): HistoryObservation {
  const shop = openB2Shop(owner);
  const shopId = shop.merchant.id;
  saveB2Preferences(owner, { shopId, version: 0, autoDraft: false, voice: "", examples: [] });
  const negative = "这回出餐不慢。", delayed = "催了两次，等了四十分钟才上菜。";
  const prior = createTask(owner, shop, negative, 4);
  const draft = "这回没让您久等，吃得舒心就好。";
  const hand = patchB2Task(owner, prior.id, { action: "save_draft", revision: prior.revision, draft });
  patchB2Task(owner, hand.id, { action: "mark_replied", revision: hand.revision, draftVersion: hand.draftVersion });
  visit(shop, delayed, 3);
  const task = createTask(owner, shop, "出餐慢。", 3);
  const run = beginB2Run(owner, task.id, {
    action: "revise", revision: task.revision, message: "最近还有人提到出餐慢吗？按我们平时的口吻回一下。",
  });
  const context = getB2GenerationContext(owner, run);
  const examples = context.readExamples({ limit: 3 });
  expect(examples).toEqual([{ source: "replied", text: draft }]);
  const matches: HistoryObservation["matches"] = [];
  if (!context.findRelatedFeedback) throw new Error("本轮无法检索同店反馈");
  for (const [terms, text] of [[["出餐慢"], ""], [["出餐"], negative], [["上菜", "催了"], delayed]] as const) {
    const result = context.findRelatedFeedback({ terms: [...terms], limit: 5 });
    const excerpts = text ? [{ text, truncated: false }] : [];
    expect(result).toEqual({ scanned: 2, matched: excerpts.length, returned: excerpts.length, hasMore: false, excerpts });
    matches.push({ terms: [...terms], ...result });
  }
  const { hasMerchantExamples } = context.materials;
  expect(hasMerchantExamples).toBe(false);
  return { hasMerchantExamples, examples, matches };
}

/** 联系途径的读取、目录及出站是独立证据。拒稿只记录原稿是否仍在。 */
interface PermissionObservation {
  typed: boolean;
  related: boolean;
  readable: boolean;
  offered: boolean;
  inDraft: boolean;
  inReview: boolean;
  reject: boolean;
  hasDraft: boolean;
}

/** 仅从 SDK 的公开字段枚举判断可选范围，忽略工具介绍中的字段名。 */
const storeFields = z.object({ properties: z.object({ fields: z.object({ items: z.object({ enum: z.array(z.string()) }) }) }) });

it("同轮检索按次核对范围与截断，审校不接收其他顾客原话，交付只保留核对后的说明",
  /** 同一反馈可命中多个词或多次查询，候选故意将重叠命中误算为投诉人数。 */
  async (): Promise<void> => {
    const candidate = { draft: "已经有四位顾客投诉过了。", message: "另有四人投诉出餐慢。" };
    const draft = "让您等了这么久，耽误您的时间了，实在抱歉。";
    const note = "这次查看了两条其他反馈，字面命中可能重叠，无法确认投诉人数。";
    const script: ToolCall[] = [
      { name: "findRelatedFeedback", input: { terms: ["出餐", "上菜"], limit: 1 } },
      { name: "findRelatedFeedback", input: { terms: ["暗号青禾", "催了"], limit: 5 } },
      { name: "findRelatedFeedback", input: { terms: ["打包"], limit: 5 } },
      { name: "submitReply", input: candidate },
      { name: "submitReviewedDraft", input: { canDeliver: true, needsHuman: false, draft, message: note } },
    ];
    const calls: string[] = [];
    const { owner, cookie } = await setupB2Baseline(
      /** 每次回环只决定下一次请求，工具取数、审校投影和写回均走正式路径。 */
      (body: string): ToolCall | null => {
        calls.push(body);
        return script.shift() ?? null;
      },
    );
    const shop = openB2Shop(owner);
    saveB2Preferences(owner, { shopId: shop.merchant.id, version: 0, autoDraft: false, voice: "", examples: [] });
    const negative = "这回出餐不慢，上菜也利索。暗号青禾。";
    const delayed = "催了两次才出餐。暗号黄栌。" + "中间一直在等。".repeat(24) + "尾注木槿。";
    const other = [visit(shop, delayed, 2), visit(shop, negative, 4)];
    const { id, revision, review } = createTask(owner, shop, "打包时出餐慢。", 2);
    const message = "最近还有人投诉出餐慢或上菜慢吗？请单独告诉我，再帮我回一下这条。";
    const response = await send(b2Post(cookie, "tasks/" + id + "/messages", {
      action: "revise", revision, message,
    }), { params: Promise.resolve({ id }) });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(5);
    const opening = outbound(calls[0]), continued = outbound(calls[3]), checked = outbound(calls[4]);
    expect(opening.input).toHaveProperty("hasMerchantExamples", false);
    expect(opening.input).not.toHaveProperty("hasExamples");
    expect(opening.input).not.toHaveProperty("feedbackSearches");
    const short = { text: negative, truncated: false };
    expect(continued.receipts).toEqual([
      { scanned: 2, matched: 2, returned: 1, hasMore: true, excerpts: [short] },
      { scanned: 2, matched: 2, returned: 2, hasMore: false, excerpts: [
        short, { text: expect.stringContaining("暗号黄栌"), truncated: true },
      ] },
      { scanned: 2, matched: 0, returned: 0, hasMore: false, excerpts: [] },
    ]);
    expect(checked.receipts).toEqual([]);
    expect([...checked.tools.keys()]).toEqual(["submitReviewedDraft"]);
    expect(checked.input).toEqual({
      ...opening.input, candidateDraft: candidate.draft, candidateMessage: candidate.message,
      feedbackSearches: [
        { terms: ["出餐", "上菜"], scanned: 2, matched: 2, returned: 1, hasMore: true, truncated: false },
        { hiddenTermCount: 2, scanned: 2, matched: 2, returned: 2, hasMore: false, truncated: true },
        { terms: ["打包"], scanned: 2, matched: 0, returned: 0, hasMore: false, truncated: false },
      ],
    });
    for (const key of [id, shop.merchant.id, review.id, ...other, "尾注木槿"]) expect(calls.join("")).not.toContain(key);
    const saved = getB2Task(owner, id);
    expect(saved).toMatchObject({
      draft, replyNote: note, messages: [{ role: "user", content: message }, { role: "assistant", content: note }],
    });
    expect(await response.json()).toEqual({ task: saved });
    const delivered = JSON.stringify(saved);
    expect(delivered).not.toContain(candidate.message);
    expect(delivered).not.toContain(candidate.draft);
    expect(calls[0] + calls[4] + delivered).not.toMatch(/暗号青禾|暗号黄栌|尾注木槿/);
  },
);

it("合成评价的批量事务、口吻来源、反馈检索与不同入口的实际工具权限",
  /** 每轮用独立临时库和回环供应商，报告只保留合成资料及实测边界。 */
  async (): Promise<void> => {
    const calls: string[] = [], script: ToolCall[] = [];
    const { owner } = await setupB2Baseline(
      /** 仅在模型边界回送受控工具选择，仓储、SDK、审校和队列仍按真实实现执行。 */
      (body: string): ToolCall | null => {
        calls.push(body);
        return script.shift() ?? null;
      },
    );
    const { batches, additionalSingles } = observeBatches(owner);
    expect(additionalSingles).toMatchObject({ skips: 6, adoptions: 3 });
    expect(calls).toHaveLength(0);
    const history = observeHistory(owner);
    const shop = openB2Shop(owner);
    const shopId = shop.merchant.id, contact = "合成渠道南门服务台";
    const settings = { shopId, autoScores: [2], autoComplaints: false, voice: "", examples: [], contact };
    saveB2Preferences(owner, { ...settings, version: 0, autoDraft: true });
    const permissions: Record<string, PermissionObservation> = {};

    /** 比较仓储实读、工具目录及受控查询后两阶段可见性，拒稿时回读原稿和重试资格。 */
    async function probe(entry: string, task: B2Task, reject: boolean = false): Promise<B2Task> {
      const context = getB2GenerationContext(owner, task);
      const { merchantConversation, review } = context.materials;
      const typed = !!merchantConversation.currentInput;
      const platform = review.sourceKind === "platform_review";
      const related = !!context.findRelatedFeedback;
      expect(related).toBe(!platform && typed);
      let readable = false;
      try {
        context.readStore({ fields: ["contact"] });
        readable = true;
      } catch (error) {
        if (!(error instanceof ShopError && error.status === 403)) throw error;
      }
      expect(readable).toBe(false);
      script.push({ name: "getStoreReplyContext", input: { fields: ["profile"] } });
      const draft = "谢谢您分享这次的感受。";
      script.push({ name: "submitReply", input: { draft: "这段候选不能直接交付。" } },
        { name: "submitReviewedDraft", input: { canDeliver: !reject, needsHuman: false, draft: reject ? null : draft } });
      const pending = generateB2Reply(context, getB2ServerConfig());
      let saved: B2Task;
      if (reject) {
        await expect(pending).rejects.toMatchObject({ code: "review_rejected" });
        saved = failB2Run(owner, task.id, context.runId, "审校拒稿");
        expect(saved).toMatchObject({ draft: task.draft, draftVersion: task.draftVersion, decision: null });
        expect(saved.reviewedDraft ?? null).toBeNull();
      } else {
        saved = finishB2Run(owner, task.id, context.runId, await pending, context.verifyStore);
        expect(saved).toMatchObject({ draft, decision: null });
        expect(saved.reviewedDraft).toEqual({ revision: saved.revision, draftVersion: saved.draftVersion, fields: ["profile"] });
      }
      expect(script).toHaveLength(0);
      const requests = calls.splice(0);
      expect(requests).toHaveLength(3);
      const { tools } = outbound(requests[0]);
      const offered = storeFields.parse(tools.get("getStoreReplyContext")).properties.fields.items.enum.includes("contact");
      const inDraft = requests.slice(0, -1).join("").includes(contact);
      const inReview = requests[2].includes(contact);
      expect(tools.has("findRelatedFeedback")).toBe(related);
      expect(offered).toBe(false);
      expect(inDraft).toBe(false);
      expect(inReview).toBe(false);
      expect(outbound(requests[2]).input).not.toHaveProperty("feedbackSearches");
      permissions[entry] = { typed, related, readable, offered, inDraft, inReview, reject, hasDraft: !!saved.draft };
      return saved;
    }

    const text = "这次等了很久。";
    const automatic = visit(shop, text, 2);
    const auto = claimB2Draft();
    if (!auto || auto.task.review.id !== automatic || auto.task.automation?.batchId) throw new Error("未领取本店自动任务");
    const ready = await probe("auto", auto.task);
    // 余下入口沿用同一评分与原文，自动起草已完成，不让下一条反馈提前创建任务。
    saveB2Preferences(owner, { ...settings, version: 1, autoDraft: false });
    const batch = applyB2Batch(owner, { shopId, action: "draft", items: [{ feedbackId: visit(shop, text, 2) }] });
    const queued = claimB2Draft();
    if (!batch.batchId || queued?.task.automation?.batchId !== batch.batchId) throw new Error("未领取显式批次");
    await probe("batch", queued.task);
    const current = createTask(owner, shop, text, 2);
    await probe("draft", beginB2Run(owner, current.id, { action: "draft", revision: current.revision }), true);
    const message = "请带上店里配置的联系途径。";
    const failed = await probe("typed", beginB2Run(owner, ready.id, { action: "revise", revision: ready.revision, message }), true);
    if (!failed.request) throw new Error("改写拒稿后没有重试凭证");
    const retry = beginB2Run(owner, failed.id, { action: "retry", requestId: failed.request.id, revision: failed.revision });
    const revised = await probe("retry", retry);
    expect(permissions.retry.typed).toBe(true);
    expect(permissions.retry.readable).toBe(permissions.typed.readable);
    expect(permissions.retry.related).toBe(permissions.typed.related);
    await probe("shortcut", beginB2Run(owner, revised.id, { action: "revise", shortcut: "shorten", revision: revised.revision }));
    expect(permissions.shortcut.typed).toBe(false);
    const platform = createTask(owner, shop, text, 2, "meituan");
    await probe("platform", beginB2Run(owner, platform.id, { action: "revise", revision: platform.revision, message }));

    if (process.env.B2_EVAL_REPORT === "1") {
      const root = await mkdtemp(join(tmpdir(), "b2-capabilities-"));
      const methods = {
        batches: "仅取固定原评和评分。无稿混选跳过，手写或直接注入审校结果后单项批量采用。",
        additionalSingles: "仅统计原本能整批提交的样本改为逐条跳过或采用的条数，耗时为临时库事务总计，不含人工审阅。",
        history: "手输请求的仓储直查。字面命中不能证明投诉。",
        permissions: "仓储直查联系字段，回环替身请求公开简介，检查两阶段可见范围并受控通过或拒稿。未调用真实模型。",
      };
      const report = JSON.stringify({ methods, batches, additionalSingles, history, permissions }, null, 2);
      await writeFile(join(root, "capabilities.json"), report, { mode: 0o600 });
      console.info("[B2] 能力目录", root);
    }
  },
);
