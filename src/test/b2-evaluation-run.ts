/**
 * B2 隔离评测入口。冻结样本及真实连接的比较条件，按题保存结果。
 * 计费调用需要显式预算。只在测试进程使用，不读取生产任务或共享密钥。
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { evaluationRow, limitsSchema, trial } from "../../test/b2-review.mts";
import type { B2ServerConfig } from "@/server/b2/config";
import {
  b2ReplyHoldout, b2ReplyPairs, b2ReplySamples, b2ReplyTeachingSamples, type B2ReplySample,
} from "../../test/fixtures/b2-reply";

/** 固定组用于跨版本比较，教学和能力对照参与回环，留出组只在验收时按编号选择。 */
export const replaySamples: readonly B2ReplySample[] = [...b2ReplySamples, ...b2ReplyTeachingSamples, ...b2ReplyPairs];

/** 评测运行的唯一受控输入，调用上限按整个目录（含续跑）计。 */
export interface EvaluationPlan {
  live: boolean;
  rounds: number;
  samples: readonly B2ReplySample[];
  limits?: z.infer<typeof limitsSchema>;
  save: boolean;
  resume?: string;
}

/** 真实连接限明确单号、逗号分隔的编号或原有四十条。无效选择不允许降级为全量。 */
export function evaluationPlan(live: boolean, env: Readonly<Record<string, string | undefined>>): EvaluationPlan {
  const save = live || env.B2_EVAL_REPORT === "1";
  if (!live) return { live, save, samples: replaySamples, rounds: 1 };
  const wanted = env.B2_EVAL_SAMPLE?.trim();
  if (!wanted) throw new Error("真实评测须显式指定 B2_EVAL_SAMPLE。");
  const available = new Map<string, B2ReplySample>();
  for (const sample of [...replaySamples, ...b2ReplyHoldout]) available.set(sample.id, sample);
  const selected: B2ReplySample[] = [];
  const seen = new Set<string>();
  if (wanted === "all") selected.push(...b2ReplySamples);
  else for (const id of wanted.split(",")) {
    const sample = available.get(id);
    if (!sample || seen.has(id)) throw new Error("评测编号不存在或重复。");
    selected.push(sample);
    seen.add(id);
  }
  if (!env.B2_EVAL_LIMITS) throw new Error("计费评测需要 B2_EVAL_LIMITS 中的调用数及费用上限。");
  return {
    live, save, samples: selected, rounds: z.coerce.number().int().min(1).max(3).parse(env.B2_EVAL_ROUNDS ?? 1),
    limits: limitsSchema.parse(JSON.parse(env.B2_EVAL_LIMITS)), resume: env.B2_EVAL_RESUME,
  };
}

/** 冻结输入及标注的摘要。比较时不依赖数组中的临时排序或随机任务编号。 */
export function sampleDigest(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

/** 每个样本与每次重复独立配对，盲评卡号单独随机生成。 */
export type Trial = z.output<typeof trial>;

/** 交替倒序运行，减小同一批样本总是最先或最后到达的影响。 */
export function trials(plan: EvaluationPlan): Trial[] {
  const items: Trial[] = [];
  for (let round = 1; round <= plan.rounds; round++) {
    for (const sample of round % 2 ? plan.samples : [...plan.samples].reverse()) {
      items.push({ id: sample.id, sampleHash: sampleDigest(sample), round });
    }
  }
  return items;
}

/** 只解析断点恢复所需字段，保留该题完整的原始诊断和盲评投影。 */
const savedCase = evaluationRow.loose().extend({
  steps: z.array(z.unknown()),
  halt: z.string().nullable(),
});

/** 报告中的单次受理结果，原始连接、任务编号和门店身份不允许写入。 */
export type SavedCase = z.output<typeof savedCase>;

/** 单版本盲评卡，不能复用完整评测记录。 */
type BlindCard = SavedCase["blind"] & { card: string };

/** 每项开始前按最坏情况留出整轮额度，完成后只扣除实际发出的请求次数。 */
export function checkAllowance(plan: EvaluationPlan, spent: number, reserve: number): void {
  if (!plan.live) return;
  const limit = plan.limits;
  if (!limit || spent + reserve > Math.min(limit.maxCalls, Math.floor(limit.budgetMicros / limit.maxCallMicros))) {
    throw new Error("剩余调用或费用额度无法覆盖此次请求，已停止评测。");
  }
}

/** 私有目录只复用本工具自己的报告，调用方不能指定任意文件作为写入目标。 */
async function outputDirectory(resume?: string): Promise<string> {
  const base = await realpath(tmpdir());
  if (!resume) return mkdtemp(join(base, "b2-evaluation-"));
  const root = await realpath(resume);
  if (dirname(root) !== base || !/^b2-evaluation-[a-zA-Z0-9]{6}$/.test(basename(root))) {
    throw new Error("续跑目录必须是原评测产生的私有临时目录。");
  }
  return root;
}

/** 原子更新单份私有报告，避免进程被中止时损坏已完成条目。 */
async function saveJson(path: string, data: unknown): Promise<void> {
  const temp = path + "." + randomUUID();
  await writeFile(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx" });
  await rename(temp, path);
}

/** 每个目录一次只允许一个执行者领取同一题，未确认的在途费用须人工核对。 */
interface Journal {
  root: string;
  start(index: number): Promise<SavedCase | undefined>;
  finish(row: SavedCase): Promise<void>;
  publish(): Promise<void>;
}

/** 私有快照按题原子替换，完整性摘要覆盖包括失败记录在内的全部受理项。 */
const checkpoint = z.looseObject({ metrics: z.array(savedCase), digest: z.string() });

/** 核对版本、输入、计价和完整的已完成前缀。恢复后每题仍须经过与首次执行相同的断言。 */
export async function openJournal(
  plan: EvaluationPlan, config: B2ServerConfig, cases: Trial[],
): Promise<Journal> {
  const version = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const root = await outputDirectory(plan.resume);
  const { model, maxSteps, timeoutMs } = config;
  const header = {
    version, model, maxSteps, timeoutMs, live: plan.live, cases,
    endpoint: plan.live ? sampleDigest(config.baseUrl) : null, limits: plan.limits ?? null,
  };
  const snapshot = join(root, "metrics.json");
  const claim = join(root, "pending");
  const metrics: SavedCase[] = [];
  let spent = 0;
  if (plan.resume) {
    const parsed: unknown = JSON.parse(await readFile(snapshot, "utf8"));
    const { digest, metrics: completed, ...prior } = checkpoint.parse(parsed);
    if (!isDeepStrictEqual(header, prior) || digest !== sampleDigest(completed) || completed.length > cases.length) {
      throw new Error("续跑条件改变或快照缺损，禁止重发。");
    }
    for (const [i, row] of completed.entries()) {
      if (!isDeepStrictEqual(trial.parse(row), cases[i])) throw new Error("已完成的评测记录不连续。");
      metrics.push(row);
      spent += row.steps.length;
    }
  } else await saveJson(snapshot, { ...header, metrics, digest: sampleDigest(metrics) });
  return {
    root,
    /** 请求中断后保留占用标记。两个进程即使读到同一快照，也不能先后重发同一题。 */
    async start(index: number): Promise<SavedCase | undefined> {
      if (index < metrics.length) return metrics[index];
      if (index !== metrics.length || !cases[index]) throw new Error("评测必须按冻结清单逐项恢复。");
      checkAllowance(plan, spent, maxSteps + 1);
      try {
        await writeFile(claim, String(index), { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        throw new Error("本题仍在执行或上次费用未知，禁止自动重发。");
      }
      const current = z.object({ digest: z.string() }).parse(JSON.parse(await readFile(snapshot, "utf8")));
      if (current.digest !== sampleDigest(metrics)) {
        await unlink(claim);
        throw new Error("评测进度已更新，请重新读取报告。");
      }
      return undefined;
    },
    /** 保存完整结果后释放占用标记，故障和拒稿也计入已发出的请求次数。 */
    async finish(row: SavedCase): Promise<void> {
      const result = savedCase.parse(row);
      if (!isDeepStrictEqual(trial.parse(result), cases[metrics.length])) throw new Error("本题不能替换其他评测结果。");
      metrics.push(result);
      spent += row.steps.length;
      await saveJson(snapshot, { ...header, metrics, digest: sampleDigest(metrics) });
      await unlink(claim);
    },
    /** 盲评文件只使用最终交付和白名单材料，顺序与样本编号无关。 */
    async publish(): Promise<void> {
      const cards = metrics.map(/** 只分享业务材料和最终结果。 */ (row: SavedCase): BlindCard => ({ card: row.card, ...row.blind }));
      cards.sort(/** 随机卡号与执行次序无关。 */ (a: BlindCard, b: BlindCard): number => a.card.localeCompare(b.card));
      await saveJson(join(root, "review.json"), cards);
    },
  };
}
