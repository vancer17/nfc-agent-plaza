/** A1 评价任务足迹，采集启用时间统一存档。历史周按当时可见的步骤和提交时间复算。 */
import type { DatabaseSync } from "node:sqlite";
import { withShopDb } from "./store";
import type { A1Progress, FunnelPeriod, TaskSource, TaskStep } from "@/domain/a1/task";
import type { B1Window } from "@/domain/b1/evidence";

export const IDLE_MINUTES = 30;

/** 只把本版本开始后的真实交互纳入任务；初次创建时登记观察起点。 */
export function initializeA1Funnel(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS a1_task_coverage (version INTEGER PRIMARY KEY, since TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS a1_task_starts (
      visit TEXT PRIMARY KEY, shop TEXT NOT NULL, card TEXT NOT NULL, origin TEXT NOT NULL, started TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS a1_task_shop_start ON a1_task_starts(shop,started);
    CREATE TABLE IF NOT EXISTS a1_task_steps (
      visit TEXT NOT NULL REFERENCES a1_task_starts(visit), sequence INTEGER NOT NULL,
      stage TEXT NOT NULL, observed TEXT NOT NULL, PRIMARY KEY(visit,sequence));`);
  if (!db.prepare("SELECT 1 FROM a1_task_coverage WHERE version=1").get()) {
    db.prepare("INSERT OR IGNORE INTO a1_task_coverage(version,since) VALUES(1,?)").run(new Date().toISOString());
  }
}

/** 在写访问的同一事务内调用；只有主动评分的第一步可以新建任务。提交后拒绝迟到步骤。 */
export function recordA1Progress(db: DatabaseSync, visit: string, shop: string, card: string, progress: A1Progress) {
  if (db.prepare("SELECT 1 FROM store_feedback WHERE visit=?").get(visit)) return;
  const now = new Date().toISOString();
  if (progress.sequence === 1 && (progress.step === "details" || progress.step === "private_feedback")) {
    db.prepare("INSERT OR IGNORE INTO a1_task_starts(visit,shop,card,origin,started) VALUES(?,?,?,?,?)")
      .run(visit, shop, card, progress.source, now);
  }
  db.prepare(`INSERT OR IGNORE INTO a1_task_steps(visit,sequence,stage,observed)
    SELECT visit,?,?,? FROM a1_task_starts WHERE visit=? AND shop=? AND card=?`)
    .run(progress.sequence, progress.step, now, visit, shop, card);
}

export interface A1TaskRow {
  pointLabel: string;
  card: string;
  origin: TaskSource;
  firstStep: "details" | "private_feedback";
  started: string;
  observed: string;
  step: TaskStep;
  completedAt: string | null;
  idle: boolean;
}

export function readA1FunnelRows(shopId: string, window: B1Window) {
  return withShopDb(db => {
    initializeA1Funnel(db);
    const since = String(db.prepare("SELECT since FROM a1_task_coverage WHERE version=1").get()!.since);
    const tablesExist = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_feedback'").get();
    const rows = tablesExist ? db.prepare(`SELECT v.point,t.card,t.origin,t.started,s.observed,s.stage,first_stage.stage AS first_step,
      CASE WHEN json_extract(f.payload,'$.submitted')<? THEN json_extract(f.payload,'$.submitted') END AS done
      FROM a1_task_starts t JOIN store_visits v ON v.id=t.visit AND v.shop=t.shop
      JOIN a1_task_steps first_stage ON first_stage.visit=t.visit AND first_stage.sequence=1
      JOIN a1_task_steps s ON s.visit=t.visit AND s.sequence=(
        SELECT MAX(earlier.sequence) FROM a1_task_steps earlier WHERE earlier.visit=t.visit AND earlier.observed<?)
      LEFT JOIN store_feedback f ON f.visit=t.visit AND f.shop=t.shop
      WHERE t.shop=? AND t.started>=? AND t.started<? ORDER BY t.started DESC,t.visit`)
      .all(window.end, window.end, shopId, window.start, window.end) : [];
    const cutoff = Date.parse(window.end) - IDLE_MINUTES * 60_000;
    const records: A1TaskRow[] = rows.map(row => ({
      pointLabel: String(row.point), card: String(row.card), origin: row.origin as TaskSource,
      firstStep: row.first_step as A1TaskRow["firstStep"],
      started: String(row.started), observed: String(row.observed), step: row.stage as TaskStep,
      completedAt: row.done ? String(row.done) : null, idle: !row.done && Date.parse(String(row.observed)) <= cutoff,
    }));
    const coverage = since >= window.end ? "none" : since > window.start ? "partial" : "full";
    const result: FunnelPeriod = { coverage, started: records.length, completed: 0, pending: 0, idle: 0,
      rate: null, lastSteps: {}, sources: {} };
    for (const row of records) {
      result.sources[row.origin] = (result.sources[row.origin] ?? 0) + 1;
      if (row.completedAt) result.completed++;
      else if (row.idle) {
        result.idle++;
        result.lastSteps[row.step] = (result.lastSteps[row.step] ?? 0) + 1;
      } else result.pending++;
    }
    if (records.length > 0) result.rate = Math.round(result.completed / records.length * 1000) / 10;
    return { since, records, summary: result };
  });
}
