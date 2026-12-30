/**
 * 应用工厂本地项目目录。与旧应用共用门店归属、修订号、租约和运行槽。
 * SQLPage 文件和业务行只存在于私有运行服务，目录仅交易不可变版本引用。
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { canGenerate } from "@/config/factory-sql";
import { sqlTurn, type SqlApp, type SqlOperation, type SqlSummary } from "@/domain/app-factory/sql-model";
import { RequestError } from "@/server/request";
import { transaction } from "@/server/shops/database";
import { catalogQuery, factoryDb, listApps, type Scope } from "./repository";

const taskSchema = z.object({
  id: z.uuid(), action: z.enum(["create", "modify", "publish"]), stage: z.string(), error: z.string().nullable(),
});
const snapshot = z.object({
  ref: z.string().regex(/^[a-f0-9]{32}$/), digest: z.string().regex(/^[a-f0-9]{64}$/),
  title: z.string().trim().min(1).max(32), summary: z.string(), checks: z.array(z.string()).min(1),
});
const schema = z.object({
  engine: z.literal("sqlpage"), active: z.boolean(), activatedAt: z.number(),
  draft: snapshot.nullable(), live: snapshot.nullable(), backup: snapshot.nullable(),
  undo: z.object({ draft: snapshot, history: z.array(sqlTurn) }).nullable(),
  history: z.array(sqlTurn), versions: z.array(z.object({ title: z.string(), version: z.int() })),
  task: taskSchema.nullable(), lastRequest: z.uuid(), attempt: z.uuid().optional(),
});

/** 目录中固定到一次读取的项目，不直接序列化给前端。 */
export type Project = Scope & {
  id: string; shopName: string; revision: number; updatedAt: number; data: z.infer<typeof schema>;
};
/** 领取时固定任务标识，迟到的完成回执无权推进下一项任务。 */
export type SqlJob = { app: Project; task: z.infer<typeof taskSchema> };
const query = catalogQuery + " AND json_extract(a.document,'$.engine')='sqlpage'";

/** 按照持久化格式解析本地项目，损坏的文档不能被用来启动运行时。 */
function read(row?: Record<string, SQLOutputValue>): Project {
  if (!row) throw new RequestError(404, "当前门店找不到这个应用。");
  const data = schema.parse(JSON.parse(String(row.document)));
  if (data.task && row.state === "running" && Number(row.lease_until) <= Date.now()) {
    data.task.error = "上次任务已中断，请刷新并重试。";
  }
  return { id: String(row.id), owner: String(row.owner), shopId: String(row.shop_id), shopName: String(row.shop_name),
    revision: Number(row.revision), updatedAt: Number(row.updated_at), data };
}

/** 必须同时满足门店、账户和应用编号。 */
function select(db: DatabaseSync, scope: Scope, id: string): Project {
  return read(db.prepare(query + " WHERE a.owner=? AND a.shop_id=? AND a.id=?").get(scope.owner, scope.shopId, id));
}

/** 对外只提供当前工作台需要的版本与对话。 */
export function present(project: Project): SqlApp {
  const { id, shopId, shopName, revision, updatedAt, data } = project;
  const { draft, active, live, task, history, versions, activatedAt } = data;
  const current = active ? live : draft;
  const provisional = history[0]?.text.slice(0, 16) || "新应用";
  return { id, shopId, shopName, revision, updatedAt, active, engine: "sqlpage", activatedAt, history, task, versions,
    title: current?.title ?? provisional, description: current?.summary ?? task?.error ?? task?.stage ?? "",
    version: versions.length, stage: task?.error ? "任务未完成" : task?.stage ?? null,
    changed: draft?.digest !== live?.digest || draft?.title !== live?.title,
    draftTitle: draft?.title ?? provisional, checks: draft?.checks ?? [], hasDraft: !!draft,
    canGenerate: canGenerate(shopId), canUndo: !!data.undo };
}

/** 兼容无引擎标记的旧目录。全店读取不下发对话、校验结果和运行凭据。 */
export function projectCatalog(owner: string, shopId: string | null, legacy: boolean): SqlSummary[] {
  const old = legacy ? listApps(owner, shopId) : [];
  return factoryDb(/** 以目录最新变更时间合并两个引擎。 */ db => {
    const rows = db.prepare(query + " WHERE a.owner=? AND (? IS NULL OR a.shop_id=?)").all(owner, shopId, shopId);
    const apps: SqlSummary[] = rows.map(/** 白名单提取摘要。 */ row => {
      const { id, shopId, shopName, title, description, version, active, stage, changed, updatedAt, activatedAt } = present(read(row));
      return { id, shopId, shopName, title, description, version, active, stage, changed, updatedAt, activatedAt, engine: "sqlpage" };
    });
    const dates = db.prepare("SELECT updated_at FROM factory_apps WHERE id=?");
    for (const entry of old) apps.push({ ...entry, engine: "baserow", description: "登记与查询",
      updatedAt: Number(dates.get(entry.id)?.updated_at), activatedAt: 0 });
    return apps.sort(/** 更新靠前。 */ (a,b) => b.updatedAt - a.updatedAt);
  });
}

/** 每次打开页面前重新核验门店归属。 */
export function getProject(scope: Scope, id: string): Project {
  return factoryDb(/** 使用同一个已授权快照。 */ db => select(db, scope, id));
}

/** 队列状态与项目版本始终原子切换。 */
function save(db: DatabaseSync, app: Project): SqlApp {
  const data = schema.parse(app.data);
  const state = data.task && !data.task.error ? "queued" : "idle";
  const updatedAt = Date.now();
  db.prepare("UPDATE factory_apps SET revision=revision+1,document=?,updated_at=?,state=?,lease_until=0 WHERE id=?")
    .run(JSON.stringify(data), updatedAt, state, app.id);
  return present({ ...app, revision: app.revision + 1, updatedAt, data });
}

/** 在目录事务内验证写入互斥、过期页面和任务占用。 */
function editable(db: DatabaseSync, app: Project, revision: number, stop = false): void {
  if (app.revision !== revision) throw new RequestError(409, "应用已更新，请刷新后再试。");
  if (app.data.task && !app.data.task.error && !stop) throw new RequestError(409, "请等待当前任务结束或先停止。");
  if (db.prepare("SELECT 1 FROM factory_apps WHERE id=? AND write_until>?").get(app.id, Date.now())) {
    throw new RequestError(409, "应用正在保存记录，请稍后再试。");
  }
}

/** 申请可恢复的任务身份。 */
function task(action: SqlJob["task"]["action"], id: string = randomUUID()): SqlJob["task"] {
  return { id, action, stage: "正在排队", error: null };
}

/** 相同受理号重放只返回已有结果；新指令从当前草稿继续，绝不取正式数据。 */
export function submitProject(scope: Scope, input: {
  id?: string; revision?: number; requestId: string; taskId: string; turn: z.infer<typeof sqlTurn>;
}): SqlApp {
  const { owner, shopId } = scope;
  const { id, revision, taskId, requestId, turn } = input;
  return factoryDb(/** 受理与入队不能拆分。 */ db => transaction(db, /** 在写锁内校验版本。 */ () => {
    if (id) {
      const app = select(db, scope, id);
      if (app.data.lastRequest === requestId) return present(app);
      editable(db, app, revision ?? 0);
      app.data.history = [...app.data.history.slice(-30), turn];
      app.data.lastRequest = requestId;
      app.data.task = task(app.data.draft ? "modify" : "create", taskId);
      return save(db, app);
    }
    const previous = db.prepare(query + " WHERE a.owner=? AND a.shop_id=? AND a.request_id=?").get(owner, shopId, requestId);
    if (previous) return present(read(previous));
    const count = db.prepare("SELECT count(*) n FROM factory_apps WHERE owner=? AND shop_id=?").get(owner, shopId);
    if (Number(count?.n) >= 50) throw new RequestError(409, "本店应用数量已达到上限。");
    const appId = randomUUID();
    const data: Project["data"] = { engine: "sqlpage", active: false, activatedAt: 0, draft: null, live: null, backup: null,
      undo: null, history: [turn], versions: [], task: task("create", taskId), lastRequest: requestId };
    db.prepare(`INSERT INTO factory_apps(id,owner,shop_id,request_id,revision,document,updated_at,state)
      SELECT ?,owner,id,?,1,?,?,'queued' FROM shops WHERE owner=? AND id=?`)
      .run(appId, requestId, JSON.stringify(data), Date.now(), owner, shopId);
    return present(select(db, scope, appId));
  }));
}

/** 经营者显式触发发布、停用或调整草稿。未提交的工作不改变侧栏营业版本。 */
export function operateProject(scope: Scope, id: string, revision: number, action: SqlOperation, title?: string): SqlApp {
  return factoryDb(/** 保持所有应用状态切换线性化。 */ db => transaction(db, /** 约束操作前置条件。 */ () => {
    const app = select(db, scope, id), d = app.data;
    editable(db, app, revision, action === "stop");
    switch (action) {
      case "stop":
        if (!d.task || d.task.error || d.task.action === "publish") throw new RequestError(409, "当前任务不能停止。");
        d.task.error = "已停止生成，之前的版本仍然可用。";
        break;
      case "retry":
        if (!d.task?.error) throw new RequestError(409, "当前没有可重试的任务。");
        if (d.task.action !== "publish") {
          if (!canGenerate(scope.shopId)) throw new RequestError(503, "当前门店暂时无法生成应用。");
          if (d.history.at(-1)?.files.length) throw new RequestError(422, "上传资料已清除，请重新添加附件并发送。");
        }
        d.task = task(d.task.action);
        break;
      case "pause":
        if (!d.active) throw new RequestError(409, "当前应用没有启用。");
        d.active = false;
        d.task = null;
        break;
      case "publish":
        if (!d.draft || !d.draft.checks.length || d.task?.error && d.task.action !== "publish") {
          throw new RequestError(409, "请先完成草稿检查或修复上次修改。");
        }
        if (d.active && !present(app).changed) throw new RequestError(409, "营业版已经是最新版本。");
        d.task = task("publish");
        break;
      case "rename":
        if (!d.draft || !title) throw new RequestError(409, "请先完成草稿并填写名称。");
        d.undo = { draft: d.draft, history: d.history };
        d.draft = { ...d.draft, title };
        d.task = null;
        break;
      case "undo":
        if (!d.undo) throw new RequestError(409, "没有可以撤销的草稿修改。");
        d.draft = d.undo.draft;
        d.history = d.undo.history;
        d.undo = null;
        d.attempt = undefined;
        d.task = null;
        break;
    }
    return save(db, app);
  }));
}

/** 单个生成槽，领取与旧版共用的唯一索引一起限制同一经营者并发。 */
export function claimProject(): SqlJob | null {
  return factoryDb(/** 空闲时避免反复拿写锁。 */ db => {
    const now = Date.now();
    if (!db.prepare(`SELECT 1 FROM factory_apps WHERE (state='queued' OR (state='running' AND lease_until<=?))
      AND json_extract(document,'$.engine')='sqlpage' LIMIT 1`).get(now)) return null;
    return transaction(db, /** 过期任务只能由经营者重试。 */ () => {
      db.prepare(`UPDATE factory_apps SET state='idle',lease_until=0,revision=revision+1,
        document=json_set(document,'$.task.error','任务已中断或门店归属已变更，请核对后重试。')
        WHERE json_extract(document,'$.engine')='sqlpage' AND ((state='running' AND lease_until<=?) OR
        (state IN ('queued','running') AND NOT EXISTS (SELECT 1 FROM shops s WHERE s.id=shop_id AND s.owner=factory_apps.owner)))`).run(now);
      if (db.prepare("SELECT 1 FROM factory_apps WHERE state='running' AND json_extract(document,'$.engine')='sqlpage'").get()) return null;
      const row = db.prepare(query + ` WHERE a.state='queued' AND NOT EXISTS (
        SELECT 1 FROM factory_apps b WHERE b.owner=a.owner AND b.state='running') ORDER BY a.updated_at LIMIT 1`).get();
      if (!row) return null;
      const app = read(row), task = app.data.task;
      if (!task) throw new Error("缺少应用任务");
      db.prepare("UPDATE factory_apps SET state='running',lease_until=? WHERE id=?").run(now + 30_000, app.id);
      return { app, task };
    });
  });
}

/** 只有仍持有相同任务租约的处理者可提交新快照。失败回执沿用旧版本及其数据库。 */
export function finishProject(job: SqlJob, error?: string): boolean {
  return factoryDb(/** 同事务校验租约及提交绑定。 */ db => transaction(db, /** 不接受过期或跨门店提交。 */ () => {
    const row = db.prepare(query + " WHERE a.id=? AND a.state='running' AND a.lease_until>?").get(job.app.id, Date.now());
    if (!row) return false;
    const app = read(row);
    if (!app.data.task || app.data.task.id !== job.task.id || app.revision !== job.app.revision) return false;
    if (error) {
      app.data.task.error = error;
      app.data.attempt = job.app.data.attempt;
    }
    else { app.data = job.app.data; app.data.task = null; }
    save(db, app);
    return true;
  }));
}

/** 整个正式库切换期间拒绝新提交。旧营业页不能把内容送到新库。 */
export async function withProjectPage<T>(scope: Scope, id: string, live: boolean, post: boolean,
  run: (version: string) => Promise<T>): Promise<T> {
  const token = randomUUID();
  /** 选择当前数据版本，同时占用仅限写入的短租约。 */
  function authorize(db: DatabaseSync): string {
    const d = select(db, scope, id).data;
    const version = live ? d.active && d.live : d.draft;
    if (!version) throw new RequestError(404, "应用暂未启用或已停用。");
    if (post) {
      if (d.task && !d.task.error && (!live || d.task.action === "publish")) throw new RequestError(409, "正在切换应用，请稍后刷新。");
      const now = Date.now();
      if (!db.prepare("UPDATE factory_apps SET write_id=?,write_until=? WHERE id=? AND write_until<=?")
        .run(token, now + 45_000, id, now).changes) throw new RequestError(409, "正在保存另一笔记录，请稍后重试。");
    }
    return version.ref;
  }
  const ref = factoryDb(/** 读取不占用写锁。 */ db => post ? transaction(db, /** 锁定业务库。 */ () => authorize(db)) : authorize(db));
  try { return await run(ref); }
  finally {
    if (post) factoryDb(/** 异常也只释放自己的写入令牌。 */ db => {
      db.prepare("UPDATE factory_apps SET write_id=NULL,write_until=0 WHERE id=? AND write_id=?").run(id, token);
    });
  }
}

/** 保留所有门店当前和上一次营业版本及可撤销草稿，包括已经转属、暂停的应用。 */
export function projectRefs(): string[] {
  return factoryDb(/** 对照完整目录，不受当前登录范围影响。 */ db => {
    const rows = db.prepare("SELECT document FROM factory_apps WHERE json_extract(document,'$.engine')='sqlpage'").all();
    const keep = new Set<string>();
    for (const row of rows) {
      const data = schema.parse(JSON.parse(String(row.document)));
      for (const item of [data.draft, data.live, data.undo?.draft, data.backup]) if (item) keep.add(item.ref);
    }
    return [...keep];
  });
}

/** 一次性表单回执仅保存随机编号与过期时间。不确定是否写入时必须读回，禁止浏览器刷新重复记账。 */
export function consumeSubmission(id: string, nonce: string, expiresAt: number): void {
  factoryDb(/** 在已获得业务写租约后占用本次提交。 */ db => {
    db.exec(`CREATE TABLE IF NOT EXISTS factory_submissions(
      nonce TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES factory_apps(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL
    ); CREATE INDEX IF NOT EXISTS factory_expiry ON factory_submissions(expires_at)`);
    db.prepare("DELETE FROM factory_submissions WHERE expires_at<=?").run(Date.now());
    if (!db.prepare("INSERT OR IGNORE INTO factory_submissions(nonce,app_id,expires_at) VALUES (?,?,?)")
      .run(nonce, id, expiresAt).changes) throw new RequestError(409, "该表单已经提交。请重新打开应用，核对记录后再操作。");
  });
}
