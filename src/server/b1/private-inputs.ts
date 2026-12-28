/** B1 私有补充资料。门店位置由经营者确认，周期数据按完整起止时间归档，禁止写入公开门店配置。 */
import type { DatabaseSync } from "node:sqlite";
import { withShopDb } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import type { B1Input, B1SavedWindow, B1View } from "@/domain/b1/diagnosis";
import { beijingOffsetMs, type B1Evidence } from "@/domain/b1/evidence";

function prepare(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS b1_inputs (
    shop TEXT NOT NULL REFERENCES shops(id), kind TEXT NOT NULL, window TEXT NOT NULL,
    payload TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(shop,kind,window))`);
}

/** 位置可跨周沿用，经营记录限定到当次比较的两个时间窗。 */
function windowKey(evidence: B1Evidence): string {
  return [evidence.previous.start, evidence.previous.end, evidence.current.start, evidence.current.end].join("/");
}

export function readB1Inputs(evidence: B1Evidence): B1View["inputs"] {
  return withShopDb(db => {
    prepare(db);
    const rows = db.prepare("SELECT payload FROM b1_inputs WHERE shop=? AND (window=? OR (kind='location' AND window='profile'))")
      .all(evidence.shopId, windowKey(evidence));
    const inputs: B1View["inputs"] = { staffing: null, cash: null, location: null };
    for (const row of rows) {
      const saved = JSON.parse(String(row.payload)) as B1Input | null;
      if (!saved) continue;
      if (saved.kind === "location") inputs.location = saved;
      else inputs[saved.kind] = saved;
    }
    return inputs;
  });
}

/** 重试相同提交幂等；另一个窗口已经修改数据则要求刷新，拒绝静默覆盖。 */
export function saveB1Input(evidence: B1Evidence, input: B1Input): B1Input {
  if (input.kind === "location" && !input.save) return input;
  const key = input.kind === "location" ? "profile" : windowKey(evidence);
  return withShopDb(db => {
    prepare(db);
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db.prepare("SELECT payload,revision FROM b1_inputs WHERE shop=? AND kind=? AND window=?")
        .get(evidence.shopId, input.kind, key);
      const revision = Number(row?.revision ?? 0);
      const current = row ? JSON.parse(String(row.payload)) as B1Input : null;
      if (current && JSON.stringify({ ...current, revision: 0 }) === JSON.stringify({ ...input, revision: 0 })) {
        db.exec("COMMIT");
        return current;
      }
      if ((current ? revision : 0) !== input.revision) throw new ShopError(409, "经营资料已在另一窗口更新，请刷新核对后再提交。");
      const next: B1Input = { ...input, revision: revision + 1 };
      db.prepare(`INSERT INTO b1_inputs(shop,kind,window,payload,revision) VALUES(?,?,?,?,?)
        ON CONFLICT(shop,kind,window) DO UPDATE SET payload=excluded.payload,revision=excluded.revision`)
        .run(evidence.shopId, input.kind, key, JSON.stringify(next), next.revision);
      db.exec("COMMIT");
      return next;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

/** 模型调用才占用 B1 演示预算，上海自然日内原子计次。 */
export function reserveB1Generation(): boolean {
  return withShopDb(reserveGenerationIn);
}

/** 在当前写事务内占用一次同库模型预算，派发检查点失败时一并回滚。 */
export function reserveGenerationIn(db: DatabaseSync): boolean {
  const day = new Date(Date.now() + beijingOffsetMs).toISOString().slice(0, 10);
  db.exec("CREATE TABLE IF NOT EXISTS b1_model_usage (day TEXT PRIMARY KEY, used INTEGER NOT NULL)");
  return Number(db.prepare(`INSERT INTO b1_model_usage(day,used) VALUES(?,1)
    ON CONFLICT(day) DO UPDATE SET used=used+1 WHERE used<200`).run(day).changes) === 1;
}

export interface PendingB1Question {
  callId: string;
  topic: "staffing" | "cash" | "location";
  text: string;
  reason: string;
}

/** 保存模型实际发出的非执行型工具调用，响应跨 HTTP 请求时可关联到同一授权门店和时间窗。 */
export function rememberB1Question(evidence: B1Evidence, question: PendingB1Question) {
  withShopDb(db => {
    db.exec(`CREATE TABLE IF NOT EXISTS b1_questions (id TEXT PRIMARY KEY, shop TEXT NOT NULL REFERENCES shops(id),
      window TEXT NOT NULL, data TEXT NOT NULL, created INTEGER NOT NULL)`);
    db.prepare("DELETE FROM b1_questions WHERE created < ?").run(Date.now() - 7 * 86400_000);
    db.prepare("INSERT INTO b1_questions(id,shop,window,data,created) VALUES(?,?,?,?,?)")
      .run(question.callId, evidence.shopId, windowKey(evidence), JSON.stringify(question), Date.now());
  });
}

export function readB1Question(evidence: B1Evidence, callId: string): PendingB1Question {
  return withShopDb(db => {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='b1_questions'").get();
    const row = exists && db.prepare("SELECT data FROM b1_questions WHERE id=? AND shop=? AND window=? AND created>=?")
      .get(callId, evidence.shopId, windowKey(evidence), Date.now() - 7 * 86400_000);
    if (!row) throw new ShopError(409,"此追问对应的门店或周期已更改，请重新开始诊断。");
    return JSON.parse(String(row.data)) as PendingB1Question;
  });
}

/** 清除保存的店址和坐标，只保留版本戳，防止旧标签页误删后来重新登记的地址。 */
export function removeB1Location(shopId: string, revision: number): void {
  withShopDb(db => {
    prepare(db);
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db.prepare("SELECT revision,payload FROM b1_inputs WHERE shop=? AND kind='location' AND window='profile'").get(shopId);
      if (row && row.payload !== "null") {
        if (Number(row.revision) !== revision) throw new ShopError(409, "门店位置已在另一窗口更新，请刷新后再移除。");
        db.prepare("UPDATE b1_inputs SET revision=revision+1,payload='null' WHERE shop=? AND kind='location' AND window='profile'").run(shopId);
      }
      db.exec("COMMIT");
    } catch(error) { db.exec("ROLLBACK"); throw error; }
  });
}

/** 对话中明确保存的经营数值按范围、单位与来源回显；没有填写的一期保持为空。 */
export function readChatMeasures(evidence: B1Evidence): NonNullable<B1View["chatMeasures"]> {
  return withShopDb(db => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='b1_chat_measures'").get()) return [];
    const rows = db.prepare(`SELECT scope,label,unit,quality,
      MAX(CASE WHEN period='previous' THEN amount END) previous,
      MAX(CASE WHEN period='current' THEN amount END) current
      FROM b1_chat_measures WHERE shop=? AND window=? GROUP BY scope,label,unit,quality ORDER BY scope,label,quality`)
      .all(evidence.shopId, windowKey(evidence));
    return rows.map(row => ({scope:String(row.scope),label:String(row.label),unit:String(row.unit),
      estimated:row.quality==="商家估算",previous:row.previous===null?null:Number(row.previous),current:row.current===null?null:Number(row.current)}));
  });
}

/** 工作台重入后可按期找回实际填过的对照表。旧资料在原来截止时刻读取，不套用到当前时点。 */
export function listB1Windows(shopId: string): B1SavedWindow[] {
  return withShopDb(db => {
    prepare(db);
    const hasChat = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='b1_chat_measures'").get();
    const sources = ["SELECT window,kind FROM b1_inputs WHERE shop=? AND kind IN ('staffing','cash')"];
    if (hasChat) sources.push("SELECT DISTINCT window,'chat' AS kind FROM b1_chat_measures WHERE shop=?");
    const rows = db.prepare(`SELECT window,group_concat(DISTINCT kind) kinds FROM (${sources.join(" UNION ALL ")})
      GROUP BY window ORDER BY window DESC LIMIT 8`).all(...sources.map(()=>shopId));
    return rows.map(row => {
      const [, ,start,end] = String(row.window).split("/");
      const fullWeek = Date.parse(end) - Date.parse(start) === 7 * 86400000;
      return {period:fullWeek ? "lastWeek" : "week", asOf:end,
        kinds:String(row.kinds).split(",").filter((kind):kind is "staffing"|"cash"|"chat"=>kind==="staffing" || kind==="cash" || kind==="chat"),
      };
    });
  });
}
