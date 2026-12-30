/**
 * 应用目录与后台任务仓储。与工作台使用同一 SQLite 连接机制，按经营者和门店重新核对归属。
 * 这里只持有版本、工具绑定和变更回执。订单内容留在独立表，网络操作不进入 SQLite 事务。
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { factorySpecSchema, type FactoryApp, type FactoryRow, type FactorySpec, type FactorySummary } from "@/domain/app-factory/model";
import { RequestError } from "@/server/request";
import { transaction, withShopDb } from "@/server/shops/database";
import { factoryTableSchema } from "./baserow";

/** 仅由工作台登录态和已校验的单店范围构成。 */
export type Scope = { owner: string; shopId: string };

const taskSchema = z.object({
  id: z.uuid(), action: z.enum(["create", "modify", "check", "repair", "publish"]),
  prompt: z.string(), stage: z.string(), error: z.string().nullable(),
});
const documentSchema = z.object({
  spec: factorySpecSchema, undo: factorySpecSchema.nullable(),
  draft: factoryTableSchema.nullable(), production: factoryTableSchema.nullable(),
  live: factorySpecSchema.nullable(), previous: factorySpecSchema.nullable(),
  // 正式入口最近一次变化时的修订号。编辑和检查草稿不使现用工单过期。
  liveSince: z.int().nonnegative(), version: z.int().nonnegative(), active: z.boolean(),
  history: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string() })),
  check: z.object({ passed: z.boolean(), items: z.array(z.object({
    label: z.string(), detail: z.string(), ok: z.boolean(),
  })) }).nullable(),
  task: taskSchema.nullable(),
});

/** 读取后在单次操作内部使用的状态。不得直接返回浏览器。 */
export type AppRecord = Scope & {
  id: string; shopName: string; revision: number; updatedAt: number;
  data: z.infer<typeof documentSchema>;
};
/** 领取任务时绑定原始操作及其唯一标识。 */
export type Assignment = { app: AppRecord; task: z.infer<typeof taskSchema> };

/** 新任务使用不同标识，终止后到达的旧回执不会写入下一轮。 */
export function newTask(action: Assignment["task"]["action"], prompt = ""): Assignment["task"] {
  return { id: randomUUID(), action, prompt, stage: "排队等待执行", error: null };
}

/** 租约只覆盖已领取任务，待领取任务重启后可继续。 */
export function factoryDb<T>(run: (db: DatabaseSync) => T): T {
  return withShopDb(/** 确保新站点与已升级站点都有同一套目录表。 */ (db): T => {
    db.exec(`
      -- 同一商户的创建请求去重，已存在任务由领取者完成。
      CREATE TABLE IF NOT EXISTS factory_apps (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL, revision INTEGER NOT NULL, document TEXT NOT NULL, updated_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('idle','queued','running')), lease_until INTEGER NOT NULL DEFAULT 0,
        write_id TEXT, write_until INTEGER NOT NULL DEFAULT 0, UNIQUE(owner,shop_id,request_id)
      );
      CREATE INDEX IF NOT EXISTS factory_catalog ON factory_apps(owner,shop_id,updated_at);
      CREATE INDEX IF NOT EXISTS factory_queue ON factory_apps(state,lease_until);
      -- 一个应用同一时刻最多一次正式发布或草稿变更。每个经营者同时只领取一个任务。
      CREATE UNIQUE INDEX IF NOT EXISTS factory_execution ON factory_apps(owner) WHERE state='running';
    `);
    return run(db);
  });
}

/** 旧版无引擎字段，新项目在同一目录中按引擎分发。 */
export const catalogQuery = `SELECT a.*, json_extract(s.config,'$.merchant.name') shop_name FROM factory_apps a
  JOIN shops s ON s.id=a.shop_id AND s.owner=a.owner`;
const query = catalogQuery + " AND json_extract(a.document,'$.engine') IS NULL";

/** 从已按归属筛选的行还原，不信任损坏的 JSON。 */
function read(row?: Record<string, SQLOutputValue>): AppRecord {
  if (!row) throw new RequestError(404, "找不到当前门店的应用。");
  const data = documentSchema.parse(JSON.parse(String(row.document)));
  const prefix = "af_" + String(row.id).replaceAll("-", "");
  if ((data.draft && data.draft.name !== prefix + "_draft") ||
    (data.production && data.production.name !== prefix + "_live")) {
    throw new RequestError(409, "应用与数据表绑定不一致，请联系管理员核对。");
  }
  if (data.task && row.state === "running" && Number(row.lease_until) <= Date.now()) {
    data.task.error = "执行已中断。请核对草稿并重试。";
  }
  return { id: String(row.id), owner: String(row.owner), shopId: String(row.shop_id), shopName: String(row.shop_name),
    revision: Number(row.revision), updatedAt: Number(row.updated_at), data };
}

/** 单应用操作不接受全店范围。 */
function select(db: DatabaseSync, scope: Scope, id: string): AppRecord {
  return read(db.prepare(query + " WHERE a.owner=? AND a.shop_id=? AND a.id=?").get(scope.owner, scope.shopId, id));
}

/** 始终从同一版本快照推导页面操作状态。 */
export function expose(app: AppRecord): FactoryApp {
  const { id, shopId, shopName, revision, updatedAt, data } = app;
  const { spec, live, version, history, task, check, active } = data;
  return { id, shopId, shopName, revision, updatedAt, spec, live, version, history, check, active,
    previous: !!data.previous, canUndo: !!data.undo, changed: JSON.stringify(spec) !== JSON.stringify(live),
    task: task && { action: task.action, id: task.id, stage: task.stage, error: task.error } };
}

/** 列表不携带工作区绑定或工具令牌。 */
export function listApps(owner: string, shopId: string | null): FactorySummary[] {
  return factoryDb(/** 所有门店仍限定登录主体。 */ (db): FactorySummary[] => {
    const rows = db.prepare(query + " WHERE a.owner=? AND (? IS NULL OR a.shop_id=?) ORDER BY updated_at DESC")
      .all(owner, shopId, shopId);
    return rows.map(/** 显式选择元数据，禁止通过全店视图传输应用详情。 */ (row): FactorySummary => {
      const { id, shopId, shopName, live, active, version, changed, spec, task } = expose(read(row));
      const title = (active && live ? live : spec).title;
      return { id, shopId, shopName, title, active, version, changed,
        stage: task?.error ? "任务未完成" : task?.stage ?? null };
    });
  });
}

/** 唯一进入单个应用的读入口。 */
export function getApp(scope: Scope, id: string): AppRecord {
  return factoryDb(/** 单次只读。 */ (db): AppRecord => select(db, scope, id));
}

/** 新建与入队原子完成。重放相同提交时返回已有应用。 */
export function createApp(scope: Scope, spec: FactorySpec, prompt: string, requestId: string): FactoryApp {
  const data = documentSchema.parse({ spec, undo: null, draft: null, production: null, liveSince: 0, version: 0, active: false,
    live: null, previous: null, history: [{ role: "user", text: prompt || "创建" + spec.title }], check: null, task: newTask("create") });
  return factoryDb(/** 验证商户仍拥有这家店后才能受理。 */ (db): FactoryApp =>
    transaction(db, /** 一次提交只生成一个应用。 */ (): FactoryApp => {
      const { owner, shopId } = scope;
      const existing = db.prepare(query + " WHERE a.owner=? AND a.shop_id=? AND request_id=?").get(owner, shopId, requestId);
      if (existing) return expose(read(existing));
      const count = db.prepare("SELECT count(*) n FROM factory_apps WHERE owner=? AND shop_id=?").get(owner, shopId);
      if (Number(count?.n) >= 50) throw new RequestError(409, "单店试用应用已达上限，请先使用已有应用。");
      const id = randomUUID();
      db.prepare(`INSERT INTO factory_apps(id,owner,shop_id,request_id,revision,document,updated_at,state)
        SELECT ?,owner,id,?,1,?,?,'queued' FROM shops WHERE id=? AND owner=?`)
        .run(id, requestId, JSON.stringify(data), Date.now(), shopId, owner);
      return expose(select(db, scope, id));
    }));
}

/** 状态更新与队列标记同一事务，普通读写不改变发布版本号。 */
function persist(db: DatabaseSync, app: AppRecord): FactoryApp {
  const data = documentSchema.parse(app.data);
  const state = data.task && !data.task.error ? "queued" : "idle";
  const now = Date.now();
  db.prepare("UPDATE factory_apps SET revision=revision+1,document=?,updated_at=?,state=?,lease_until=0 WHERE id=?")
    .run(JSON.stringify(data), now, state, app.id);
  return expose({ ...app, revision: app.revision + 1, updatedAt: now, data });
}

/** 检查过期标签页和正在保存的业务单据，避免新旧版本交叉写。 */
export function changeApp(scope: Scope, id: string, revision: number, change: (app: AppRecord) => void): FactoryApp {
  return factoryDb(/** 只在状态切换时加写锁。 */ (db): FactoryApp =>
    transaction(db, /** 读取、验证和更新不能分开。 */ (): FactoryApp => {
      const app = select(db, scope, id);
      if (revision !== app.revision) throw new RequestError(409, "应用已经更新，请刷新后再操作。");
      const saving = db.prepare("SELECT 1 FROM factory_apps WHERE id=? AND write_until>?").get(id, Date.now());
      if (saving) throw new RequestError(409, "有单据正在保存，请稍后重试。");
      change(app);
      return persist(db, app);
    }));
}

/** 短租约串行化业务写请求。服务调用须在租期前超时，释放只能针对同一令牌。 */
export async function writeRow(scope: Scope, id: string, revision: number, live: boolean,
  run: (app: AppRecord) => Promise<FactoryRow>): Promise<FactoryRow> {
  const token = randomUUID();
  const app = factoryDb(/** 先固定目标版本，在事务外访问业务表。 */ (db): AppRecord =>
    transaction(db, /** 同一应用写入互斥，正式版仍可与新草稿并行使用。 */ (): AppRecord => {
      const current = select(db, scope, id), task = current.data.task;
      if (revision > current.revision || (live ? revision < current.data.liveSince : revision !== current.revision)) {
        throw new RequestError(409, "应用已经更新，请重新打开记录。");
      }
      if (task && !task.error && (!live || task.action === "publish")) throw new RequestError(409, "正在处理当前版本，请稍后再保存。");
      const now = Date.now();
      const claimed = db.prepare("UPDATE factory_apps SET write_id=?,write_until=? WHERE id=? AND write_until<=?")
        .run(token, now + 45_000, id, now);
      if (!claimed.changes) throw new RequestError(409, "另一笔单据正在保存，请稍后重试。");
      return current;
    }));
  try { return await run(app); }
  finally {
    factoryDb(/** 失败也释放本次短租约。 */ (db): void => {
      db.prepare("UPDATE factory_apps SET write_id=NULL,write_until=0 WHERE id=? AND write_id=?").run(id, token);
    });
  }
}

/** 队列只在有任务时加写锁；过期任务保留可重试回执，不静默重复模型计费。 */
export function claim(): Assignment | null {
  return factoryDb(/** 两个进程可同时轮询，最终领取以写事务为准。 */ (db): Assignment | null => {
    const now = Date.now();
    if (!db.prepare("SELECT 1 FROM factory_apps WHERE (state='queued' OR (state='running' AND lease_until<=?)) AND json_extract(document,'$.engine') IS NULL LIMIT 1").get(now)) return null;
    return transaction(db, /** 按经营者限流和全局槽位在同一事务领取。 */ (): Assignment | null => {
      // 已经转属的记录不能再经原经营者查询，先回收它们的执行槽，避免跨店阻塞。
      db.prepare(`UPDATE factory_apps SET state='idle',lease_until=0,revision=revision+1,
        document=json_set(document,'$.task.error','门店归属已变化，本次任务已停止。')
        WHERE state IN ('running','queued') AND NOT EXISTS (
          SELECT 1 FROM shops s WHERE s.id=factory_apps.shop_id AND s.owner=factory_apps.owner)`).run();
      const expired = db.prepare(query + " WHERE a.state='running' AND a.lease_until<=?").all(now);
      for (const row of expired) persist(db, read(row));
      if (Number(db.prepare("SELECT count(*) n FROM factory_apps WHERE state='running'").get()?.n) >= 2) return null;
      const row = db.prepare(query + ` WHERE a.state='queued' AND NOT EXISTS (
        SELECT 1 FROM factory_apps b WHERE b.owner=a.owner AND b.state='running') ORDER BY a.updated_at LIMIT 1`).get();
      if (!row) return null;
      const app = read(row), task = app.data.task;
      if (!task) throw new Error("工厂待执行任务缺失");
      db.prepare("UPDATE factory_apps SET state='running',lease_until=? WHERE id=?").run(now + 30_000, app.id);
      return { app, task };
    });
  });
}

/** 核对租约、门店归属与取消状态。进度回报不更改用户看到的版本号。 */
export function renew(job: { app: { id: string }; task: { id: string; stage: string } }, stage?: string): boolean {
  return factoryDb(/** JSON 更新只写阶段名称，不写未核验的中间结果。 */ (db): boolean => {
    const now = Date.now();
    return !!db.prepare(`UPDATE factory_apps SET lease_until=?,document=json_set(document,'$.task.stage',?)
      WHERE id=? AND state='running' AND lease_until>? AND json_extract(document,'$.task.id')=?
      AND EXISTS (SELECT 1 FROM shops WHERE id=factory_apps.shop_id AND owner=factory_apps.owner)`)
      .run(now + 30_000, stage ?? job.task.stage, job.app.id, now, job.task.id).changes;
  });
}

/** 只有原任务仍然有效才提交变更，出错保留上次可用配置和失败回执。 */
export function finish(job: Assignment, error?: string): boolean {
  return factoryDb(/** 最终核验防止迟到的结果覆盖新版本或停用状态。 */ (db): boolean =>
    transaction(db, /** 提交范围只包含本次任务。 */ (): boolean => {
      const row = db.prepare(query + " WHERE a.id=? AND a.state='running' AND a.lease_until>?").get(job.app.id, Date.now());
      if (!row) return false;
      const current = read(row);
      if (current.data.task?.id !== job.task.id || current.revision !== job.app.revision) return false;
      if (error) current.data.task.error = error;
      else { current.data = job.app.data; current.data.task = null; }
      persist(db, current);
      return true;
    }));
}
