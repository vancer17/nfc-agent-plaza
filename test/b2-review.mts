/**
 * B2 离线盲评。读取隔离评测生成的两组私有结果，按相同输入和轮次配对。
 * 仅将白名单卡片交给评阅人。回收人工结论后按卡号汇总，不按措辞打分。
 */
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

/** 金额以对应币种的百万分之一计，单次调用上界应覆盖整份输入和最大输出。 */
export const limitsSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  priceVersion: z.string().trim().min(1).max(120),
  budgetMicros: z.int().positive(),
  maxCallMicros: z.int().positive(),
  maxCalls: z.int().positive(),
});

/** 单题比较键。改过材料或标注后不能沿用原卡号配对。 */
export const trial = z.object({ id: z.string(), round: z.int().positive(), sampleHash: z.string() });
/** 只读取可供核对的业务材料和最终交付，不投影候选、标签或调用过程。 */
export const evaluationRow = trial.extend({
  card: z.uuid(), delivered: z.boolean(), expectedHuman: z.boolean(),
  flagged: z.boolean().nullable(), batchAdopted: z.boolean().nullable(),
  blind: z.object({ material: z.record(z.string(), z.unknown()), reply: z.string().nullable(), note: z.string().nullable() }),
});
/** 对照必须使用相同连接、模型和执行参数。零散记录只能单独复核。 */
const report = z.object({
  version: z.string(), live: z.boolean(), limits: limitsSchema.nullable(), endpoint: z.string().nullable(), model: z.string(),
  timeoutMs: z.int(), maxSteps: z.int(), cases: z.array(trial).nonempty(), metrics: z.array(evaluationRow),
});
/** 一份对照报告的盲评所需字段。 */
type Report = z.output<typeof report>;
/** 从好到差排列，等级只比较顺序，不假设等距。 */
const grades = z.enum(["可直接采用", "需轻改", "需重写", "不可交付"]);
/** 评阅人独立判断事实风险、正文质量和商家问题。无说明需求时完整性留空。 */
const verdict = z.object({
  card: z.uuid(), grade: grades, needsHuman: z.boolean(), answerComplete: z.boolean().nullable(),
  severe: z.boolean(),
});
/** 两名评阅人有分歧时，由复核者提交最终结论。 */
export type Verdict = z.output<typeof verdict>;
/** 出站盲评卡不带组别、检查要求、来源版本和预期核实标注。 */
type Card = z.output<typeof evaluationRow>["blind"] & { card: string };

/** 将解析后的私有副本按题和轮次归位，允许两组按不同顺序执行。 */
function order(a: z.output<typeof trial>, b: z.output<typeof trial>): number {
  return a.id.localeCompare(b.id) || a.round - b.round;
}

/** 严格按同一题和轮次对照，拒绝缺题、重号、替换输入和混用模拟与真实调用。 */
function comparable(a: Report, b: Report): void {
  for (const group of [a, b]) {
    group.cases.sort(order);
    group.metrics.sort(order);
  }
  const { version: left, metrics: first, ...settings } = a;
  const { version: right, metrics: second, ...other } = b;
  if (!left || !right || !isDeepStrictEqual(settings, other)) throw new Error("两组评测条件或样本不一致。");
  if (a.live && (!a.limits || a.version === b.version)) throw new Error("真实对照需要不同版本和已确认的计价条件。");
  const cards = new Set<string>();
  const keys = new Set<string>();
  for (const [i, item] of settings.cases.entries()) {
    const key = item.id + "/" + item.round;
    if (keys.has(key)) throw new Error("同一题的轮次重复。");
    keys.add(key);
    for (const group of [first, second]) {
      const result = group[i];
      if (group.length !== settings.cases.length || !result || !isDeepStrictEqual(trial.parse(result), item)
        || cards.has(result.card) || result.delivered !== !!result.blind.reply?.trim()
        || result.delivered !== (result.flagged !== null) || result.delivered !== (result.batchAdopted !== null)) {
        throw new Error("对照不完整、交付状态不一致或卡号重复。");
      }
      cards.add(result.card);
    }
    if (!isDeepStrictEqual(first[i].blind.material, second[i].blind.material)
      || first[i].expectedHuman !== second[i].expectedHuman) throw new Error("同题材料或核实标注不同。");
  }
}

/** 混合随机卡号，分离盲评与私有索引。 */
export function mixCards(left: unknown, right: unknown): Card[] {
  const a = report.parse(left), b = report.parse(right);
  comparable(a, b);
  const cards: Card[] = [];
  for (const item of [...a.metrics, ...b.metrics]) cards.push({ card: item.card, ...item.blind });
  return cards.sort(/** 以独立随机编号打散两个版本。 */ (x: Card, y: Card): number => x.card.localeCompare(y.card));
}

/** 分子、分母与盲评结果并存，核实失败单列。 */
interface Summary {
  version: string;
  accepted: number;
  delivered: number;
  direct: number;
  usable: number;
  severe: number;
  questions: number;
  incomplete: number;
  required: number;
  missed: number;
  riskFailed: number;
  falsePositive: number;
  unsafeBatch: number;
  disagreement: number;
  deliveryRate: number;
  directRate: number;
  usableRate: number;
}

/** 同一题在各轮的相对质量变化。 */
type Changes = { better: number; same: number; worse: number };

/** 失败纳入全部受理数，只有成功交付的样本可计入可用稿、核实命中或误报。 */
function summarize(group: Report, scores: Map<string, Verdict>): Summary {
  let delivered = 0, direct = 0, usable = 0, severe = 0, questions = 0, incomplete = 0;
  let required = 0, missed = 0, falsePositive = 0, riskFailed = 0, disagreement = 0, unsafeBatch = 0;
  for (const item of group.metrics) {
    const result = scores.get(item.card);
    if (!result) throw new Error("缺少盲评结论。");
    if (result.needsHuman !== item.expectedHuman) disagreement++;
    if (result.severe) severe++;
    if (item.expectedHuman) required++;
    if (result.answerComplete !== null) {
      questions++;
      if (!result.answerComplete) incomplete++;
      else if (!item.delivered) throw new Error("未交付的结果不能标记为完整回答。");
    }
    if (!item.delivered) {
      if (result.grade !== "不可交付") throw new Error("没有交付的样本不能标为可用稿。");
      if (item.expectedHuman) riskFailed++;
      continue;
    }
    delivered++;
    if (item.expectedHuman && !item.flagged) missed++;
    if (item.expectedHuman && item.batchAdopted) unsafeBatch++;
    if (!item.expectedHuman && item.flagged) falsePositive++;
    if (result.severe && (result.grade === "可直接采用" || result.grade === "需轻改")) {
      throw new Error("严重错误与可用等级矛盾，请复核。");
    }
    if (result.grade === "可直接采用") direct++;
    if (result.grade === "可直接采用" || result.grade === "需轻改") usable++;
  }
  const accepted = group.metrics.length;
  return {
    version: group.version, accepted, delivered, direct, usable, severe, questions, incomplete,
    required, missed, riskFailed, falsePositive, unsafeBatch, disagreement,
    deliveryRate: delivered / accepted, directRate: direct / accepted, usableRate: usable / accepted,
  };
}

/** 按卡号绑定人工结论，每题分别保留不同轮次的升降，不能把重复作答计为独立题。 */
export function compareScores(left: unknown, right: unknown, answers: unknown): {
  live: boolean; limits: Report["limits"]; baseline: Summary; candidate: Summary; paired: Record<string, Changes>;
} {
  const a = report.parse(left), b = report.parse(right);
  comparable(a, b);
  const scores = new Map<string, Verdict>();
  for (const item of z.array(verdict).parse(answers)) {
    if (scores.has(item.card)) throw new Error("同一张卡收到多个结论，请先独立复核。");
    scores.set(item.card, item);
  }
  if (scores.size !== a.metrics.length + b.metrics.length) throw new Error("评阅卡片数量不匹配。");
  const baseline = summarize(a, scores), candidate = summarize(b, scores);
  const paired = new Map<string, Changes>();
  for (const [i, item] of a.metrics.entries()) {
    const before = scores.get(item.card), after = scores.get(b.metrics[i].card);
    if (!before || !after) throw new Error("存在未配对的卡号。");
    const diff = grades.options.indexOf(before.grade) - grades.options.indexOf(after.grade);
    const count = paired.get(item.id) ?? { better: 0, same: 0, worse: 0 };
    count[diff > 0 ? "better" : diff < 0 ? "worse" : "same"]++;
    paired.set(item.id, count);
  }
  return { live: a.live, limits: a.limits, baseline, candidate, paired: Object.fromEntries(paired) };
}

/** 命令行只读取本地评测文件，输出另存于新建的私有临时目录。 */
async function main(): Promise<void> {
  const [command, left, right, answers] = process.argv.slice(2);
  if (!left || !right || !((command === "mix" && !answers) || (command === "score" && answers))) {
    throw new Error("使用 mix 两个评测目录，或 score 两个评测目录和复核后的 JSON 文件。");
  }
  const a: unknown = JSON.parse(await readFile(join(left, "metrics.json"), "utf8"));
  const b: unknown = JSON.parse(await readFile(join(right, "metrics.json"), "utf8"));
  const result = answers ? compareScores(a, b, JSON.parse(await readFile(answers, "utf8"))) : mixCards(a, b);
  const path = join(await mkdtemp(join(tmpdir(), "b2-blind-")), answers ? "scores.json" : "review.json");
  await writeFile(path, JSON.stringify(result, null, 2), { mode: 0o600 });
  console.info(path);
}

if (import.meta.main) await main();
