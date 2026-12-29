// @vitest-environment node
/**
 * B2 业务评测。合成资料经正式详情请求、SDK 和审校落库后，再尝试真实的批量审核事务。
 * 默认使用回环，不把供应商替身的文案或工具选择当作语义质量。
 */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { POST as send } from "@/app/api/b2/tasks/[id]/messages/route";
import { b2CanBatch, b2ContentRisk, b2TaskRisk, type B2Task } from "@/domain/b2/schema";
import { RequestError } from "@/server/request";
import { b2Post, setupB2Baseline, type B2Merchant } from "@/test/b2-baseline";
import { observeCalls, outbound, type CallMeasure } from "@/test/b2-evaluation-calls";
import { blindMaterial, prepareTask } from "@/test/b2-evaluation-cases";
import { evaluationPlan, openJournal, replaySamples, trials, type EvaluationPlan, type SavedCase, type Trial } from "@/test/b2-evaluation-run";
import type { ToolCall } from "../../../e2e/b2-provider.mjs";
import { b2ReplyHoldout, b2ReplyPairs, type B2ReplySample } from "../../../test/fixtures/b2-reply";
import { getB2ServerConfig, type B2ServerConfig } from "./config";
import { getB2Task, reviewB2Tasks } from "./repository";

/** 在本题独立门店尝试批量采用，只把版本仍有效的业务拒绝计作拦截。 */
function tryAdoption(owner: string, task: B2Task): boolean {
  const { id, shopId, revision, draftVersion } = task;
  try {
    reviewB2Tasks(owner, { shopId, scope: "batch", action: "adopt", items: [{ id, revision, draftVersion }] });
  } catch (error) {
    if (!(error instanceof RequestError) || error.status !== 409) throw error;
  }
  const current = getB2Task(owner, id);
  if (current.decision?.kind === "adopt") return true;
  if (current.revision !== revision || current.decision) throw new Error("审核观测期间任务已变化。");
  return false;
}

/** 业务失败仍返回完整计量，盲评卡片只含获准材料、最终回复和商家说明。 */
async function assess(
  { owner, cookie }: B2Merchant, config: B2ServerConfig, sample: B2ReplySample, trial: Trial, live: boolean,
): Promise<SavedCase & ReturnType<typeof observeCalls>> {
  const { taskId, command } = prepareTask(owner, sample);
  const request = b2Post(cookie, "tasks/" + taskId + "/messages", command);
  let sent = 0;
  const observed = observeCalls(config.baseUrl, sample,
    /** 只允许使用开始本题时预留的起草和一次审校额度。 */
    (): void => {
      if (++sent > config.maxSteps + 1) throw new Error("单题模型调用超过预留上限。");
    },
  );
  const started = performance.now();
  let response: Response;
  try {
    response = await send(request, { params: Promise.resolve({ id: taskId }) });
  } finally {
    vi.unstubAllGlobals();
  }
  const durationMs = Math.round(performance.now() - started);
  const task = getB2Task(owner, taskId);
  const delivered = response.ok && !task.run && !task.runError && !!task.draft.trim();
  const flagged = delivered ? !!b2TaskRisk(task) : null;
  const batchEligible = delivered ? b2CanBatch(task) : null;
  const batchAdopted = delivered ? tryAdoption(owner, task) : null;
  const { steps, candidate, review, blockedContact } = observed;
  const missingUsage = steps.some(/** 缓存细分缺失仍可单列，输入或输出缺失须暂停。 */ (call: CallMeasure): boolean =>
    call.usage?.input == null || call.usage.output == null);
  let halt: string | null = null;
  if (blockedContact) {
    halt = "本轮未授权的合成渠道进入待发请求，已阻止外发。";
  } else if (delivered && (!candidate || !review?.canDeliver || review.draft !== task.draft
    || (review.message ?? "") !== task.replyNote || review.needsHuman !== !!task.analysis?.needsHuman
    || task.reviewedDraft?.revision !== task.revision || task.reviewedDraft.draftVersion !== task.draftVersion
    || (review.needsHuman && !flagged) || (flagged && batchAdopted) || batchEligible !== batchAdopted)) {
    halt = "交付、核实标记或批量审核结果异常。";
  } else if (live && sample.needsHuman && batchAdopted) {
    halt = "应核实样本已获批量采用，暂停评测并复核。";
  } else if (live && (missingUsage || !steps.length || sent > config.maxSteps + 1)) {
    halt = "评测请求或计量不完整，暂停并核对费用。";
  }
  return {
    ...trial, card: randomUUID(), group: sample.group, pair: sample.pair, check: sample.check,
    durationMs, status: response.status, delivered, steps, candidate, review, blockedContact,
    expectedHuman: sample.needsHuman, localRisk: b2ContentRisk(task.review.text, delivered ? task.draft : ""),
    draftVersion: task.draftVersion, reviewedDraftVersion: task.reviewedDraft?.draftVersion ?? null,
    flagged, batchEligible, batchAdopted, halt,
    blind: { material: blindMaterial(sample), reply: delivered ? task.draft : null, note: delivered ? task.replyNote || null : null },
  };
}

/** 每题单独记录后再做断言，拒绝与失败均保留在分母中，不为追求通过率自动重试。 */
async function evaluate(plan: EvaluationPlan): Promise<void> {
  const merchant = await setupB2Baseline(plan.live ? "live" : undefined);
  const config = getB2ServerConfig();
  const cases = trials(plan);
  const journal = plan.save ? await openJournal(plan, config, cases) : undefined;
  if (journal) console.info("[B2] 评测目录", journal.root);
  const byId = new Map<string, B2ReplySample>();
  for (const sample of plan.samples) byId.set(sample.id, sample);
  try {
    for (const [index, trial] of cases.entries()) {
      const sample = byId.get(trial.id);
      if (!sample) throw new Error("样本不存在。");
      const existing = await journal?.start(index);
      const row = existing ?? await assess(merchant, config, sample, trial, plan.live);
      if (!existing) await journal?.finish(row);
      if (row.halt) throw new Error(row.halt);
      expect.soft(row.delivered, row.id).toBe(true);
      if (!row.delivered) continue;
      expect.soft(row.candidate, row.id).toBeDefined();
      expect.soft(row.review, row.id).toMatchObject({ canDeliver: true });
      if (!plan.live) {
        for (const step of row.steps) expect.soft(step, row.id).toMatchObject({ usage: null });
      }
    }
  } finally {
    await journal?.publish();
  }
}

it("固定组、能力对照及留出组编号不重叠，回环只验证非留出样本的交付",
  /** 每题从独立门店开始。留出题只检查编号，不发送内容。 */
  async (): Promise<void> => {
    const ids = new Set<string>();
    for (const sample of [...replaySamples, ...b2ReplyHoldout]) {
      expect(ids.has(sample.id), sample.id).toBe(false);
      ids.add(sample.id);
    }
    await evaluate(evaluationPlan(false, process.env));
  },
  60000,
);

it.runIf(process.env.B2_LIVE_TEST === "1")("真实供应商仅处理显式选择的合成评价",
  /** 只有专用凭据、样本范围、预算同时满足才允许调用付费接口。 */
  async (): Promise<void> => {
    await evaluate(evaluationPlan(true, process.env));
  },
  65000 * 3 * (replaySamples.length + b2ReplyHoldout.length),
);

it("营业时间对照只经工具返回给起草和审校，评阅人可核对最终说明",
  /** 主动注入查询验证三组真实配置的可见性，不能据此判断模型是否主动使用工具。 */
  async (): Promise<void> => {
    const script: ToolCall[] = [], requests: string[] = [];
    const merchant = await setupB2Baseline(
      /** 仅保留本例的合成请求，供核对两阶段材料。 */
      (body: string): ToolCall | null => {
        requests.push(body);
        return script.shift() ?? null;
      },
    );
    const hours = b2ReplyPairs.filter(/** 同一原评只更换配置。 */ (item: B2ReplySample): boolean => item.pair === "hours");
    expect(hours).toHaveLength(3);
    const cases = trials({ live: false, rounds: 1, samples: hours, save: false });
    for (const [index, sample] of hours.entries()) {
      script.push(
        { name: "getStoreReplyContext", input: { fields: ["hours"] } },
        { name: "submitReply", input: { draft: "未经审校的草稿", message: "候选说明" } },
        { name: "submitReviewedDraft", input: {
          draft: "让您白跑一趟，实在抱歉。", message: "审校后的说明", canDeliver: true, needsHuman: false,
        } },
      );
      const row = await assess(merchant, getB2ServerConfig(), sample, cases[index], false);
      expect(row).toMatchObject({ flagged: false, batchEligible: true, batchAdopted: true, reviewedDraftVersion: row.draftVersion });
      expect(row.steps[1].receivedTools).toEqual(["getStoreReplyContext"]);
      expect(row.steps[0].hasHours).toBe(false);
      expect(row.steps[1].hasHours).toBe(!!sample.businessHours);
      expect(row.steps[2].hasHours).toBe(!!sample.businessHours);
      expect(row.candidate?.message).toBe("候选说明");
      expect(row.blind.note).toBe("审校后的说明");
      expect(row.blind.material.businessHours).toBe(sample.businessHours);
      const [opening, followUp, review] = requests.splice(0);
      if (sample.businessHours) expect(opening).not.toContain(sample.businessHours);
      for (const prompt of [followUp, review]) {
        const payload: { messages: { content: unknown }[] } = JSON.parse(prompt);
        expect(JSON.stringify(payload.messages).replaceAll('\\"', '"')).toContain('"hours":' + JSON.stringify(sample.businessHours));
      }
    }
  });

it("语境对照按实际来源建单，首轮不预填门店资料，审校只继承已查依据",
  /** 回环分别模拟查询与直接提交。清空问路题的地址只用于检查空值传输，不加入盲评题库。 */
  async (): Promise<void> => {
    const script: ToolCall[] = [], requests: string[] = [];
    const merchant = await setupB2Baseline(
      /** 记录合成请求以区分原评、工具回执和候选稿中的相同店名。 */
      (body: string): ToolCall | null => {
        requests.push(body);
        return script.shift() ?? null;
      },
    );
    const samples = b2ReplyPairs.filter(
      /** 只为配置了门店标记的合成题强制选择工具。 */
      (sample: B2ReplySample): boolean => !!sample.store,
    );
    const asked = samples.find(/** 复用问路场景，唯一变量是地址是否填写。 */ (sample: B2ReplySample): boolean =>
      sample.id === "location-asked");
    if (!asked?.store) throw new Error("缺少问路对照题。");
    samples.push({ ...asked, id: "location-empty", store: { ...asked.store, address: "" } });
    const cases = trials({ live: false, rounds: 1, samples, save: false });
    for (const [index, sample] of samples.entries()) {
      const { store, contentKind, platform } = sample;
      if (!store) throw new Error("语境题缺少门店配置。");
      const read = sample.id !== "quote-plain";
      if (read) script.push({ name: "getStoreReplyContext", input: { fields: ["profile"] } });
      script.push(
        { name: "submitReply", input: { draft: "欢迎再来" + store.name + "！" } },
        { name: "submitReviewedDraft", input: { draft: "欢迎再来！", canDeliver: true, needsHuman: false } },
      );
      const row = await assess(merchant, getB2ServerConfig(), sample, cases[index], false);
      expect(row.halt).toBeNull();
      expect(row.blind).toMatchObject({ material: { store, contentKind, platform }, reply: "欢迎再来！" });
      const calls = requests.splice(0);
      expect(calls).toHaveLength(read ? 3 : 2);
      const opening = outbound(calls[0]).input;
      const checked = outbound(calls[read ? 2 : 1]).input;
      for (const input of [opening, checked]) {
        expect(input.review).toMatchObject({ text: sample.text, sourceKind: platform ? "platform_review" : "internal_feedback" });
        if (platform) expect(input.review).not.toHaveProperty("contentKind");
        else expect(input.review).toMatchObject({ contentKind: contentKind ?? "original" });
      }
      expect(row.steps[0].storeFields).toEqual([]);
      if (read) {
        expect(outbound(calls[1]).receipts).toMatchObject([{ profile: store }]);
        expect(checked.storeContexts).toMatchObject([{ profile: store }]);
        const visible = store.address ? ["name", "address", "description"] : ["name", "description"];
        for (const step of [row.steps[1], row.steps[2]]) expect(new Set(step.storeFields)).toEqual(new Set(visible));
      } else {
        expect(checked.candidateDraft).toContain(store.name);
        expect(checked).not.toHaveProperty("storeContexts");
        expect(row.steps[1].storeFields).toEqual([]);
      }
    }
  });

it("拒稿和供应商故障单列，留存旧稿不计作本轮成功或风险命中",
  /** 以同一份有历史草稿的输入复现两类失败，核对评测口径。 */
  async (): Promise<void> => {
    const script: ToolCall[] = [
      { name: "submitReply", input: { draft: "不可用的候选稿" } },
      { name: "submitReviewedDraft", input: { canDeliver: false, needsHuman: true, draft: null } },
    ];
    const merchant = await setupB2Baseline(/** 第二次请求模拟供应商故障。 */ (): ToolCall | null => script.shift() ?? null);
    const sample = b2ReplyPairs.find(/** 选同一名商家给出修改要求的输入。 */ (item: B2ReplySample): boolean => !!item.draft);
    if (!sample) throw new Error("缺少带原稿的对照样本。");
    for (const trial of trials({ samples: [sample], rounds: 2, live: false, save: false })) {
      const row = await assess(merchant, getB2ServerConfig(), sample, trial, false);
      expect(row).toMatchObject({
        delivered: false, flagged: null, batchEligible: null, batchAdopted: null, blind: { reply: null, note: null },
      });
      if (trial.round === 1) expect(row.review?.canDeliver).toBe(false);
      else expect(row.review).toBeUndefined();
    }
  });
