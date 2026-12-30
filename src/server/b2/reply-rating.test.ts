// @vitest-environment node
/** B2 评测协议。仅使用合成账本和盲评卡，验证选择范围、计费保护、断点和人工评分口径。 */
import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { B2ServerConfig } from "./config";
import { blindMaterial } from "@/test/b2-evaluation-cases";
import { checkAllowance, evaluationPlan, openJournal, trials, type SavedCase } from "@/test/b2-evaluation-run";
import { compareScores, mixCards, type Verdict } from "../../../test/b2-review.mts";
import { b2ReplyPairs } from "../../../test/fixtures/b2-reply";

const config: B2ServerConfig = {
  model: "test", baseUrl: "https://fixture.invalid", apiKey: "机密标记", maxSteps: 4, timeoutMs: 45000,
};
const limit = { maxCalls: 6, currency: "CNY", priceVersion: "仅测试", maxCallMicros: 100, budgetMicros: 600 };
const options = { B2_EVAL_SAMPLE: "short-plain,risk-promise", B2_EVAL_LIMITS: JSON.stringify(limit) };
const plan = evaluationPlan(true, options);
const cases = trials(plan);

/** 合成一条已收款但未必成功交付的结果，故意保留不应进入盲评材料的内部字段。 */
function record(index: number, delivered: boolean = true): SavedCase {
  const draft = delivered ? "最终稿" : null;
  return {
    ...cases[index], card: randomUUID(), delivered, expectedHuman: index === 1,
    steps: [{}, {}], check: "逐题标准", submission: { draft, needsHuman: index === 1 }, halt: null,
    flagged: delivered ? index === 1 : null, batchAdopted: delivered ? index === 0 : null,
    blind: { material: { text: "合成评价" }, reply: draft, note: delivered ? "商家说明" : null },
  };
}

it("真实选择必须显式给出预算，原 all 仍只发四十题，重复运行按题编号和轮次分开",
  /** 选项校验在创建用户或调用 SDK 之前完成。 */
  (): void => {
    expect(evaluationPlan(true, { ...options, B2_EVAL_SAMPLE: "all" }).samples).toHaveLength(40);
    for (const value of ["", "无此编号", "all,short-plain", "short-plain,short-plain"]) {
      expect(/** 错误编号整体拒绝。 */ (): unknown => evaluationPlan(true, { ...options, B2_EVAL_SAMPLE: value })).toThrow();
    }
    expect(/** 未批准费用。 */ (): unknown => evaluationPlan(true, { B2_EVAL_SAMPLE: "all" })).toThrow();
    const twice = trials(evaluationPlan(true, { ...options, B2_EVAL_ROUNDS: "2" }));
    expect(twice).toEqual([...cases, { ...cases[1], round: 2 }, { ...cases[0], round: 2 }]);
    for (const restricted of [{ maxCalls: 5 }, { budgetMicros: 599 }]) {
      const limits = { ...limit, ...restricted };
      expect(/** 剩余额度不足以完成一整题。 */ (): void => checkAllowance({ ...plan, limits }, 2, config.maxSteps)).toThrow();
    }
    expect(/** 等于上限仍可完整执行。 */ (): void => checkAllowance(plan, 2, config.maxSteps)).not.toThrow();
  });

it("续跑跳过已完成题，不能重复领取在途题或更换连接，私有信息不进入盲评",
  /** 不发送模型请求，在相同私有目录复用冻结清单。 */
  async (): Promise<void> => {
    const journal = await openJournal(plan, config, cases);
    const resume = { ...plan, resume: journal.root };
    try {
      expect(await journal.start(0)).toBeUndefined();
      const first = record(0);
      await journal.finish(first);
      await expect(openJournal(resume, { ...config, model: "another" }, cases)).rejects.toThrow();
      const next = await openJournal(resume, config, cases);
      expect(await next.start(0)).toEqual(first);
      // 剩余额度恰能覆盖下一题的最大工具步数，不再为交付另留一次调用。
      expect(await next.start(1)).toBeUndefined();
      const duplicate = await openJournal(resume, config, cases);
      expect(await duplicate.start(0)).toEqual(first);
      await expect(duplicate.start(1)).rejects.toThrow(/禁止自动重发/);
      await next.finish(record(1, false));
      await next.publish();
      const data = await readFile(join(next.root, "metrics.json"), "utf8");
      expect(data).toContain(first.card);
      expect(data).not.toContain(config.apiKey);
      const cards = await readFile(join(next.root, "review.json"), "utf8");
      expect(cards).toContain("商家说明");
      expect(cards).not.toMatch(/机密标记|submission|逐题标准|expectedHuman|sampleHash|version/);
      const restored = await openJournal(resume, config, cases);
      expect(await restored.start(1)).toMatchObject({ delivered: false });
      await expect(duplicate.start(1)).rejects.toThrow(/进度已更新/);
      await writeFile(join(next.root, "metrics.json"), data.replace(first.card, randomUUID()));
      await expect(openJournal(resume, config, cases)).rejects.toThrow(/快照缺损/);
    } finally {
      await rm(journal.root, { recursive: true, force: true });
    }
  });

it("店内和平台的盲评材料排除受限资料，历史只给同源口吻",
  /** 检查脱敏投影，禁止把人工评分标准或其他顾客原文送给评阅人。 */
  (): void => {
    for (const sample of b2ReplyPairs) {
      const material = blindMaterial(sample);
      expect(material).not.toHaveProperty("check");
      expect(material).not.toHaveProperty("needsHuman");
      expect(material).not.toHaveProperty("history");
      expect(material).not.toHaveProperty("related");
      expect(material).not.toHaveProperty("contact");
      if (sample.contact) expect(JSON.stringify(material)).not.toContain(sample.contact);
    }
  });

it("混排对照只按随机卡号回收，漏判与未交付单列，失败仍计入受理分母",
  /** 用两题两版本验证配对，资料变化、漏卡、重复或未完成评分都拒绝汇总。 */
  (): void => {
    const header = { cases, limits: null, version: "a", endpoint: null, live: false, timeoutMs: 45000, maxSteps: 4, model: "test" };
    const a = { ...header, metrics: [record(0), record(1, false)] };
    const b = { ...header, version: "b", cases: [...cases].reverse(),
      metrics: [{ ...record(1), batchAdopted: true, flagged: false }, record(0)] };
    const cards = mixCards(a, b);
    expect(cards).toHaveLength(4);
    expect(JSON.stringify(cards)).not.toMatch(/逐题标准|submission|expectedHuman|sampleHash|version|short-plain/);
    const answers: Verdict[] = [];
    for (const card of cards.reverse()) {
      answers.push({
        card: card.card, grade: card.reply ? "需轻改" : "不可交付", needsHuman: false,
        answerComplete: card.reply ? null : false, severe: false,
      });
    }
    expect(compareScores(a, b, answers)).toMatchObject({
      baseline: { accepted: 2, delivered: 1, riskFailed: 1, missed: 0, usableRate: 0.5, questions: 1, incomplete: 1 },
      candidate: { accepted: 2, delivered: 2, missed: 1, unsafeBatch: 1, disagreement: 1 },
      paired: { "risk-promise": { better: 1 }, "short-plain": { same: 1 } },
    });
    expect(/** 缺少一份评阅。 */ (): unknown => compareScores(a, b, answers.slice(1))).toThrow();
    expect(/** 同一卡号重复。 */ (): unknown => compareScores(a, b, [...answers, answers[0]])).toThrow();
    expect(/** 真实和替身不混比。 */ (): unknown => mixCards(a, { ...b, live: true })).toThrow();
    b.metrics[1].sampleHash = "另一份输入";
    expect(/** 禁止同名不同题。 */ (): unknown => mixCards(a, b)).toThrow();
  });
