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
import { b2ContentRisk, b2TaskRisk, type B2Task } from "@/domain/b2/schema";
import { ShopError } from "@/server/shops/http";
import { openB2Shop, setupB2Baseline } from "@/test/b2-baseline";
import { createTask, visit } from "@/test/b2-evaluation-cases";
import type { ToolCall } from "../../../e2e/b2-provider.mjs";
import { b2ReplySamples, type B2ReplySample } from "../../../test/fixtures/b2-reply";
import { applyB2Batch } from "./batch";
import { getB2ServerConfig } from "./config";
import type { ReplyExample } from "./context";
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
  localRisk: ReturnType<typeof b2ContentRisk>;
  finalRisk: ReturnType<typeof b2TaskRisk>;
  committed: boolean;
}

/** 取固定题的原评和评分。无稿跳过混选普通项，有稿采用单独提交以定位哪种稿件获准。 */
function observeBatches(owner: string): BatchObservation[] {
  const shop = openB2Shop(owner);
  const shopId = shop.merchant.id;
  saveB2Preferences(owner, { shopId, version: 0, autoDraft: false, voice: "", examples: [] });
  const rows: BatchObservation[] = [];
  for (const id of ["short-plain", "risk-refund", "risk-promise", "fact-disputed"]) {
    const sample = b2ReplySamples.find(
      /** 从固定样本中只选中当前原评。 */ (item: B2ReplySample): boolean => item.id === id,
    );
    if (!sample || sample.platform || sample.score === null) throw new Error("找不到店内对照样本 " + id);
    const { text, score } = sample;
    const items = [{ feedbackId: visit(shop, "座位很舒服。", 4) }, { feedbackId: visit(shop, text, score) }];
    const before = getB2Workspace(owner, shopId).historyCount;
    const skipped = committed(/** 商家尚未打开详情时按原评编号提交。 */ (): void => {
      applyB2Batch(owner, { shopId, action: "skip", items });
    });
    const history = getB2Workspace(owner, shopId, 1, "history");
    expect(history.historyCount - before).toBe(skipped ? items.length : 0);
    for (const item of items) {
      const saved = history.tasks.find(
        /** 以原评定位写回，避免依赖展示顺序。 */ (task: B2Task): boolean => task.review.id === item.feedbackId,
      );
      if (skipped) expect(saved).toMatchObject({ draftVersion: 0, draft: "", decision: { kind: "skip" } });
      else expect(saved).toBeUndefined();
    }
    const risk = b2ContentRisk(text);
    if (id === "risk-refund" || risk) expect(skipped).toBe(false);
    rows.push({
      sample: id, action: "skip", source: "none", injectedNeedsHuman: null, storedNeedsHuman: null,
      localRisk: risk, finalRisk: risk, committed: skipped,
    });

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
      const adopted = committed(/** 即使只勾选一条，仍应按批量审核复核。 */ (): void => {
        reviewB2Tasks(owner, { shopId, scope: "batch", action: "adopt", items: [{ id: task.id, revision, draftVersion }] });
      });
      const saved = getB2Task(owner, task.id);
      if (adopted) expect(saved.decision).toMatchObject({ kind: "adopt", draft, draftVersion });
      else expect(saved).toEqual(ready);
      const finalRisk = b2TaskRisk(ready);
      if (needsHuman) expect(ready.analysis?.needsHuman).toBe(true);
      if (needsHuman || finalRisk || id === "risk-refund") expect(adopted).toBe(false);
      if (id === "short-plain" && needsHuman === false) expect(adopted).toBe(true);
      rows.push({
        sample: id, action: "adopt", source: needsHuman === null ? "manual" : "injected",
        injectedNeedsHuman: needsHuman, storedNeedsHuman: ready.analysis?.needsHuman ?? null,
        localRisk: b2ContentRisk(text, draft), finalRisk, committed: adopted,
      });
    }
  }
  return rows;
}

/** 检索条件与实际片段同存，不把字面命中解释为投诉。 */
interface HistoryObservation {
  hasExamples: boolean;
  examples: ReplyExample[];
  matches: { terms: string[]; excerpts: string[] }[];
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
  for (const terms of [["出餐慢"], ["出餐"], ["上菜", "催了"]]) {
    const excerpts = context.findRelatedFeedback({ terms, limit: 5 });
    for (const text of excerpts) expect([negative, delayed]).toContain(text);
    expect(new Set(excerpts).size).toBe(excerpts.length);
    if (terms.includes("上菜")) expect(excerpts).toContain(delayed);
    matches.push({ terms, excerpts });
  }
  return { hasExamples: context.materials.hasExamples, examples, matches };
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

/** 从 SDK 首次出站的函数参数中读取授权范围，忽略工具介绍文字。 */
const catalog = z.object({ tools: z.array(z.object({ function: z.object({ name: z.string(), parameters: z.unknown() }) })) });
const storeFields = z.object({ properties: z.object({ fields: z.object({ items: z.object({ enum: z.array(z.string()) }) }) }) });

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
    const batches = observeBatches(owner);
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
      if (platform || !typed) expect(related).toBe(false);
      let readable = false;
      try {
        const result = context.readStore({ fields: ["contact"] });
        expect(result).toEqual({ contact });
        readable = true;
      } catch (error) {
        if (!(error instanceof ShopError && error.status === 403)) throw error;
      }
      if (platform) expect(readable).toBe(false);
      if (readable) script.push({ name: "getStoreReplyContext", input: { fields: ["contact"] } });
      const draft = "谢谢您分享这次的感受。";
      script.push({ name: "submitReply", input: { draft: "这段候选不能直接交付。" } },
        { name: "submitReviewedDraft", input: { canDeliver: !reject, needsHuman: false, draft: reject ? null : draft } });
      const pending = generateB2Reply(context, getB2ServerConfig());
      let saved: B2Task;
      if (reject) {
        await expect(pending).rejects.toMatchObject({ code: "review_rejected" });
        saved = failB2Run(owner, task.id, context.runId, "审校拒稿");
        expect(saved).toMatchObject({ draft: task.draft, draftVersion: task.draftVersion, decision: null });
      } else {
        saved = finishB2Run(owner, task.id, context.runId, await pending, context.verifyStore);
        expect(saved).toMatchObject({ draft, decision: null });
      }
      expect(script).toHaveLength(0);
      const requests = calls.splice(0);
      expect(requests[0]).not.toContain(contact);
      const tools = new Map<string, unknown>();
      for (const tool of catalog.parse(JSON.parse(requests[0])).tools) tools.set(tool.function.name, tool.function.parameters);
      const offered = storeFields.parse(tools.get("getStoreReplyContext")).properties.fields.items.enum.includes("contact");
      const inDraft = requests.slice(1, -1).join("").includes(contact);
      const inReview = requests.at(-1)?.includes(contact) ?? false;
      expect(tools.has("findRelatedFeedback")).toBe(related);
      expect(offered).toBe(readable);
      expect(inDraft).toBe(readable);
      if (!readable) expect(inReview).toBe(false);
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
    const message = "请简短一点。";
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
        history: "手输请求的仓储直查。字面命中不能证明投诉。",
        permissions: "仓储直查后，回环替身在可读时主动请求 contact，受控审校通过或拒稿。未调用真实模型。",
      };
      const report = JSON.stringify({ methods, batches, history, permissions }, null, 2);
      await writeFile(join(root, "capabilities.json"), report, { mode: 0o600 });
      console.info("[B2] 能力目录", root);
    }
  },
);
