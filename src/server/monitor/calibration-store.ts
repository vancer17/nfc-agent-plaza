/**
 * 单镜标定任务的工作台存储。只读取本机签发的授权。
 * 每次交付都在当前连接中复核登录、门店及通道范围，所有写入在短事务内做版本比较。
 */
import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { cameraAccess, type AccountIdentity } from "@/domain/account";
import { geometrySchema, namesSchema, type CalibrationCommand, type Draft, type Job, type TaskInfo } from "@/domain/calibration";
import { channelId } from "@/domain/monitor";
import { atomic, localConfig, withAccounts } from "@/server/account/database";
import { audit, identityFor } from "@/server/account/session";
import { RequestError } from "@/server/request";
import { requireOwnedShop } from "@/server/shops/store";

/** 请求内的账号凭据与目标店。marker 只用于拒绝切换账号后误发的请求。 */
export interface Caller {
  token: string;
  shop: string;
  marker: string | null;
}

/** 一项已经过结构校验的任务命令。目录查询不推导任务。 */
export type TaskCommand = Exclude<CalibrationCommand, { op: "list" }>;

const summary = z.object({
  id: z.string(), channel: channelId, label: z.string().nullable(), maintenance: z.number(),
  user_id: z.string(), publisher_id: z.string().nullable(), expires: z.number(),
});
const stored = summary.extend({
  version: z.number(), base: z.string().nullable(), geometry: z.string().nullable(), names: z.string().nullable(),
  submitted: z.number(), updated: z.number(), digest: z.string().nullable(), job: z.string().nullable(),
  job_at: z.number().nullable(), job_seen: z.number(), finished: z.number(),
});

/** 数据库内的操作范围。绝不将授权主体、内部凭据或授权确认摘要作为状态返回。 */
interface Authorized {
  task: TaskInfo;
  row: z.infer<typeof stored>;
  actor: AccountIdentity;
}

/** 已确认的当前店、主体以及授权范围查询参数，生命周期仅限一次同步读取。 */
interface Principal {
  actor: AccountIdentity;
  shop: string;
  shopName: string;
  args: (string | number)[];
  installed: boolean;
}

/** 发布预约与当前终端绑定。重试由应用查询上一次预约。 */
interface Reservation {
  session: string;
  existing: boolean;
}

/** 任务版本及当前作业只供服务端编排。 */
export interface TaskSnapshot {
  task: TaskInfo;
  draft: Draft | null;
  session: string;
  key: string | null;
  finished: boolean;
}

/** 筛选与当前版本相同、仍有效且明确授予本人的单路。名称仅用于显示，不参与授权。 */
const fields = `SELECT t.id,t.channel,t.maintenance,t.user_id,t.publisher_id,t.expires,
  (SELECT json_extract(d.value,'$.label') FROM labels l,json_each(l.devices) d
    WHERE l.shop=t.shop AND l.edge=json_extract(b.binding,'$.edgeShop')
      AND l.gateway=json_extract(b.binding,'$.gateway') AND json_extract(d.value,'$.id')=t.channel LIMIT 1) AS label`;
const conditions = ` FROM calibration_tasks t JOIN monitor_bindings b ON b.origin=t.origin AND b.shop=t.shop AND b.id=t.binding_id
  WHERE t.origin=? AND t.owner=? AND t.shop=? AND (t.user_id=? OR t.publisher_id=?)
    AND t.revoked=0 AND t.issued<=? AND t.expires>? AND json_extract(b.binding,'$.shop')=b.shop
    AND json_extract(b.binding,'$.install')=0
    AND EXISTS(SELECT 1 FROM json_each(b.binding,'$.channels') WHERE value=t.channel)`;

/** 取回当前登录的门店名称和账号，普通员工不得探测其他门店的任务。 */
function principal(db: DatabaseSync, caller: Caller): Principal {
  const actor = identityFor(db, caller.token);
  if (caller.marker !== null && caller.marker !== actor.sessionId) throw new RequestError(401, "工作台登录已变化。");
  const { shop } = caller;
  if (actor.shopIds !== null && !actor.shopIds.includes(shop)) throw new RequestError(403, "无权访问该门店。");
  const shopName = requireOwnedShop(actor.owner, shop).merchant.name;
  const installed = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='calibration_tasks'").get();
  const now = Date.now();
  const args = [localConfig().origin, actor.owner, shop, actor.userId, actor.userId, now, now];
  return { actor, shop, shopName, args, installed };
}

/** 固定和维护任务均须已有查看授权和实际通道权限，授权用途由任务独立限定。 */
function project(row: z.infer<typeof summary>, context: Principal): TaskInfo | null {
  const { actor, shop, shopName } = context;
  const maintenance = row.maintenance === 1;
  const scope = cameraAccess(actor, shop);
  if (scope !== null && !scope.includes(row.channel)) return null;
  const canEdit = row.user_id === actor.userId;
  const canPublish = row.publisher_id === actor.userId && actor.role === "admin";
  if (!canEdit && !canPublish) return null;
  return {
    task: row.id, channel: row.channel, shopName, label: row.label || row.channel, maintenance,
    expiresAt: Math.min(actor.expiresAt, row.expires), canEdit, canPublish,
  };
}

/** 仅为工作台当前门店展示已签发的有效任务。未安装标定服务时不打开任务入口。 */
export function listCalibrationTasks(caller: Caller, enabled: boolean): TaskInfo[] {
  return withAccounts(/** 目录不联查几何，不续期登录。 */ (db): TaskInfo[] => {
    const context = principal(db, caller);
    if (!enabled || !context.installed) return [];
    const tasks: TaskInfo[] = [];
    for (const row of db.prepare(fields + conditions + " ORDER BY t.issued DESC LIMIT 128").all(...context.args)) {
      const task = project(summary.parse(row), context);
      if (task) tasks.push(task);
    }
    return tasks;
  });
}

/** 每条操作和异步回执都按任务、成员、经营主体、登录终端及当前绑定重新取交集。 */
function authorized(db: DatabaseSync, caller: Caller, command: TaskCommand): Authorized {
  const context = principal(db, caller);
  const result = context.installed && db.prepare(fields + `,t.version,t.base,t.geometry,t.names,t.submitted,t.updated,
    t.digest,t.job,t.job_at,t.job_seen,t.finished` + conditions + " AND t.id=?").get(...context.args, command.task);
  if (!result) throw new RequestError(403, "标定任务已结束或不在当前授权范围。");
  const row = stored.parse(result);
  const task = project(row, context);
  if (!task || ((command.op === "save" || command.op === "submit") && !task.canEdit)
      || (command.op === "publish" && !task.canPublish))
    throw new RequestError(403, "当前任务无此操作权限。");
  return { task, actor: context.actor, row };
}

/** 未保存的草稿不推导默认规则，初始几何来自本次定格的真实计划。 */
function draft(row: Authorized["row"]): Draft | null {
  if (!row.version || !row.base || !row.geometry || !row.names) return null;
  return {
    version: row.version, base: row.base, geometry: geometrySchema.parse(JSON.parse(row.geometry)),
    names: namesSchema.parse(JSON.parse(row.names)), submitted: !!row.submitted, updatedAt: row.updated,
  };
}

/** 迟到的预检、提交和发布均不得越过草稿版本或基础计划变更。 */
function compare(row: Authorized["row"], command: TaskCommand): void {
  if (!("version" in command)) return;
  if (command.version !== row.version)
    throw new RequestError(409, "草稿已从第 " + command.version + " 版变为第 " + row.version + " 版，请重新读取后核对。");
  if (command.op !== "save" && command.op !== "overlay" && (!row.version || row.base !== command.base))
    throw new RequestError(409, "定格依据已变化，请先核对并保存新草稿。");
  if (row.job && !row.finished && !(command.op === "publish" && command.key === row.job))
    throw new RequestError(409, "该任务已有发布操作，须先核实发布结果。");
  if (command.op === "publish" && ((!row.submitted && row.job !== command.key) || row.digest !== command.digest))
    throw new RequestError(409, "请先提交与本次审批一致的标定版本。");
}

/** 读取事务快照后立即释放数据库，外部验证不持有 SQLite 写锁。 */
export function calibrationTask(caller: Caller, command: TaskCommand): TaskSnapshot {
  return withAccounts(/** 预检前后均使用当前版本。 */ (db): TaskSnapshot => {
    const { row, actor, task } = authorized(db, caller, command);
    compare(row, command);
    return { task, draft: draft(row), session: actor.sessionId, key: row.job, finished: !!row.finished };
  });
}

/** 保存或提交草稿。每次编辑都作废原确认和已完成作业引用，提交只认可边缘核验过的摘要。 */
export function writeCalibration(
  caller: Caller, command: Extract<TaskCommand, { op: "save" | "submit" }>,
): Draft {
  return withAccounts(/** 几何及审计在同一连接内写入。 */ (db): Draft => atomic(db, /** 锁内再次比较。 */ (): Draft => {
    const { actor, row } = authorized(db, caller, command);
    compare(row, command);
    if (command.op === "save") {
      db.prepare(`UPDATE calibration_tasks SET version=version+1,base=?,geometry=?,names=?,submitted=0,
        digest=NULL,updated=?,job=NULL,job_at=NULL,job_seen=0,finished=0 WHERE id=?`)
        .run(command.base, JSON.stringify(command.geometry), JSON.stringify(command.names), Date.now(), row.id);
    } else {
      db.prepare("UPDATE calibration_tasks SET submitted=1,digest=?,updated=? WHERE id=?")
        .run(command.digest, Date.now(), row.id);
    }
    audit(db, actor.username, command.op === "save" ? "保存标定草稿" : "提交标定复核", row.id);
    const saved = draft(authorized(db, caller, command).row);
    if (!saved) throw new RequestError(409, "草稿未保存。");
    return saved;
  }));
}

/** 核准时锁定本次草稿。相同幂等键只查询原结果，禁止并发二次入队。 */
export function reservePublication(
  caller: Caller, command: Extract<TaskCommand, { op: "publish" }>,
): Reservation {
  return withAccounts(/** 发布准备不可与草稿更新交错。 */ (db): Reservation => atomic(db, /** 权限与版本一并核对。 */ (): Reservation => {
    const { actor, row } = authorized(db, caller, command);
    compare(row, command);
    if (row.job === command.key) return { session: actor.sessionId, existing: true };
    if (db.prepare("SELECT 1 FROM calibration_tasks WHERE job=?").get(command.key))
      throw new RequestError(409, "该发布编号已使用。");
    db.prepare("UPDATE calibration_tasks SET job=?,job_at=?,job_seen=0,finished=0 WHERE id=?")
      .run(command.key, Date.now(), row.id);
    audit(db, actor.username, "核准标定发布", row.id + "/" + command.key);
    return { session: actor.sessionId, existing: false };
  }));
}

/** 写回边缘发布回执。撤权和版本切换后不能交付迟到结果，也不能解锁新作业。 */
export function acknowledgePublication(caller: Caller, command: TaskCommand, job: Job): void {
  withAccounts(/** 保留已收到回执的事实，通信故障不能当作未入队。 */ (db): void => atomic(db, /** 确认同一作业。 */ (): void => {
    const { actor, row } = authorized(db, caller, command);
    if (row.job !== job.id || (command.op === "publish" && command.key !== job.id))
      throw new RequestError(409, "当前发布任务已变化，请刷新。");
    const done = ["active", "inactive", "failed", "cancelled"].includes(job.state);
    if (row.finished && !done) throw new RequestError(409, "已收到更新的发布结果。");
    if (!row.job_seen || (done && !row.finished)) {
      // 终态消耗这一次提交。原幂等键仍可查询回执，新申请必须重新核对预计生效窗口。
      db.prepare("UPDATE calibration_tasks SET job_seen=1,finished=?,submitted=? WHERE id=?")
        .run(Number(done), done ? 0 : row.submitted, row.id);
      if (done) audit(db, actor.username, "标定发布回执", row.id + "/" + job.state);
    }
  }));
}

/** 只有明确拒绝，或超出入队等待时间且边缘确认从未收到这份作业，才可释放预留。 */
export function releaseReservation(caller: Caller, command: TaskCommand, key: string, refused: boolean): boolean {
  return withAccounts(/** 未知结果保持锁定，等待后续查询。 */ (db): boolean => atomic(db, /** 仅清除尚未取得回执的原作业。 */ (): boolean => {
    const { row, actor } = authorized(db, caller, command);
    if (row.job !== key || row.job_seen || row.job_at === null || (!refused && Date.now() < row.job_at + 30000)) return false;
    db.prepare("UPDATE calibration_tasks SET job=NULL,job_at=NULL WHERE id=?").run(row.id);
    audit(db, actor.username, "标定未入队", row.id);
    return true;
  }));
}
