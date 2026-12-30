/** 仅供升级兼容测试，在独立测试库中还原旧版已保存的经营资料和在途回执。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { businessTimestamp, businessWindow, diagnosisWindows, type B1Period } from "@/domain/b1/evidence";
import { supplementDefinition, type Supplement } from "@/domain/b1/supplement";
import { supplementData } from "@/server/b1/chat-supplement";
import { publish, readRun, writeChat } from "@/server/b1/chat-store";
import { analysisRevision } from "@/server/b1/run-results";

/** 历史回执中每个有值的指标与期次占一行。 */
type LegacyEntries = ReturnType<typeof supplementData>["经营者填报"];

/** 旧回执按北京时间保存每项有值的经营者填报。 */
export function legacyEntries(period: B1Period, asOf: string, detail: Supplement): LegacyEntries {
  const windows = diagnosisWindows(period, new Date(asOf));
  const entries: LegacyEntries = [];
  for (const row of detail.metrics) {
    const [指标, 单位] = supplementDefinition(row);
    for (const side of ["previous", "current"] as const) {
      const 数值 = row[side];
      if (数值 === undefined) continue;
      entries.push({
        期次: side === "current" ? "本期" : "上期", 门店: "本店", 范围: detail.scope, 指标, 数值, 单位,
        来源: detail.estimated ? "商家估算" : "按记录填报", ...businessWindow(windows[side]),
      });
    }
  }
  return entries;
}

/** 预置旧版门店资料表中的历史记录，原始统计窗口按 UTC 存放。 */
export function seedSupplement(shop: string, period: B1Period, asOf: string, detail: Supplement): void {
  writeChat(
    /** 与旧会话无关，模拟删除会话后仍保存到门店的数值。 */
    (db: DatabaseSync): void => {
      db.exec(`CREATE TABLE IF NOT EXISTS b1_chat_measures (
        shop TEXT NOT NULL REFERENCES shops(id), window TEXT NOT NULL, scope TEXT NOT NULL, label TEXT NOT NULL,
        period TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL, amount REAL NOT NULL, unit TEXT NOT NULL,
        quality TEXT NOT NULL, PRIMARY KEY(shop,window,scope,label,period))`);
      const insert = db.prepare("INSERT OR REPLACE INTO b1_chat_measures VALUES (?,?,?,?,?,?,?,?,?,?)");
      const { previous, current } = diagnosisWindows(period, new Date(asOf));
      const key = [previous.start, previous.end, current.start, current.end].join("/");
      for (const row of legacyEntries(period, asOf, detail)) {
        const side = row.期次 === "本期" ? "current" : "previous";
        insert.run(shop, key, row.范围, row.指标, side, new Date(row.开始).toISOString(), new Date(row.结束).toISOString(),
          row.数值, row.单位, row.来源);
      }
    },
  );
}

/** 将已受理但未执行的轮次还原为旧版，单独预置门店记录以模拟之后发生的更正。 */
export function seedLegacySupplement(runId: string, detail: Supplement): void {
  writeChat(
    /** 旧客户端能从回放事件、历史投影及报告依据中读取同一份补录。 */
    (db: DatabaseSync): void => {
      const run = readRun(db, runId);
      const resultId = randomUUID();
      const summary = detail.saveToShop ? "已保存至本店经营资料。" : "仅供本轮分析，未保存至门店。";
      const receipt = {
        resultId, sourceRefs: [{ supplement: run.turn_id }], status: "ready", summary,
        data: supplementData(legacyEntries(run.period, run.as_of, detail)),
        coverage: { 时区: "北京时间", 截止: businessTimestamp(run.as_of) }, truncated: false,
        limitations: detail.estimated ? ["数值由经营者估算。"] : [],
      };
      db.prepare("UPDATE b1_runs SET visible=json_set(visible,'$.supplement',json(?)) WHERE id=?")
        .run(JSON.stringify(detail), runId);
      db.prepare("UPDATE b1_run_events SET payload=json_set(payload,'$.supplement',json(?)) WHERE run=? AND seq=1")
        .run(JSON.stringify(detail), runId);
      db.prepare("INSERT INTO b1_run_results(id,run,operation,revision,parameters,receipt) VALUES (?,?,'supplement',?,?,?)")
        .run(resultId, runId, analysisRevision, JSON.stringify({ saveToShop: detail.saveToShop }), JSON.stringify(receipt));
      publish(db, run, { type: "source", source: { id: resultId, resultId, name: "本轮经营补录", summary, stage: "read" } });
    },
  );
}
