/** 经营诊断的本地会话目录。仅展示业务会话与独立单表，管理和删除按实时门店范围校验。 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { B1Period } from "@/domain/b1/evidence";
import type { HistoryDetail, HistoryExchange, HistoryItem, HistoryStatus } from "@/domain/b1/history";
import { withShopDb } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { chatSchema, liveExchange, readRun, writeChat } from "./chat-store";
import { stopBeforeHistoryDeletion } from "./chat-runs";
import { currentScope, isGroupScope } from "./group-scope";
import { historyTitle } from "./history-store";
import { reserveTitle, startNaming, titlePendingMs } from "./history-title";
import { refreshProposals } from "./note-proposals";
import { projectReport } from "./run-report";
import { purgeWorkspaceSession } from "./workspace-purge";

/** HTTP 管理动作和仓储参数使用同一组允许值。 */
export const historyAction = z.enum([
  /** 置顶未归档会话。 */
  "pin",
  /** 取消置顶。 */
  "unpin",
  /** 手工设置名称，优先于自动命名。 */
  "rename",
  /** 归档并取消置顶。 */
  "archive",
  /** 恢复至主目录。 */
  "restore",
]);

/** 经营会话与单表目录查询的公共列。正文和原始输入不进入目录查询。 */
type Entry = {
  id: string; kind: HistoryItem["kind"]; title: string; file_name: string | null;
  period: B1Period; as_of: string; updated_at: string; status: HistoryStatus;
  expires_at: string | null; pinned_at: string | null; archived_at: string | null;
  title_state: string | null; requested_ms: number | null;
};
type WorkbookInput = NonNullable<HistoryDetail["workbook"]> & {
  owner: string; shop: string; period: B1Period; asOf: string; requestId?: string;
};

const management = "g.pinned_at,g.archived_at,g.title_state,g.requested_ms";
const sessions = `SELECT s.id,'diagnosis' AS kind,coalesce(g.display_title,s.title) AS title,NULL AS file_name,
  s.period,s.as_of,s.updated_at,s.status,json_extract(s.pending,'$.expiresAt') AS expires_at,${management}
  FROM b1_sessions s LEFT JOIN b1_session_management g ON g.session=s.id
  WHERE s.owner=? AND s.scope=? AND g.deleted_at IS NULL`;
const workbooks = `SELECT w.id,'workbook' AS kind,coalesce(g.display_title,w.title) AS title,
  json_extract(nullif(w.payload,''),'$.fileName') AS file_name,w.period,w.as_of,w.updated_at,
  'done' AS status,NULL AS expires_at,${management}
  FROM b1_workbook_history w LEFT JOIN b1_session_management g ON g.session=w.id
  WHERE w.owner=? AND w.shop=? AND g.deleted_at IS NULL`;

/** 旧待答轮按中断展示，已超时的保留原状态，不改写历史。 */
function item(row: Entry): HistoryItem {
  const expired = row.status === "waiting" && row.expires_at && Date.parse(row.expires_at) <= Date.now();
  return {
    id: row.id, kind: row.kind, title: row.title, period: row.period, asOf: row.as_of, updatedAt: row.updated_at,
    status: expired ? "expired" : row.status === "waiting" ? "interrupted" : row.status,
    ...(row.file_name ? { fileName: row.file_name } : {}),
    ...(row.pinned_at ? { pinnedAt: row.pinned_at } : {}),
    ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
    ...(row.title_state === "pending" && (row.requested_ms ?? 0) + titlePendingMs > Date.now() ? { titlePending: true } : {}),
  };
}

/** 在读取或写入所用连接上复核经营者归属，拒绝门店集合已改变的历史请求。 */
function checkScope(db: DatabaseSync, owner: string, scope: string): void {
  if (!currentScope(db, owner, scope)) throw new ShopError(409, "可查看的门店已变更，请刷新后再试。");
}

/** 在已授权范围中定位未删除的目录行，跨店查询永远不能回退至工作簿。 */
function readOwned(db: DatabaseSync, owner: string, scope: string, id: string): Entry {
  checkScope(db, owner, scope);
  const row = db.prepare(sessions + " AND s.id=?").get(owner, scope, id)
    ?? (isGroupScope(scope) ? undefined : db.prepare(workbooks + " AND w.id=?").get(owner, scope, id));
  if (!row) throw new ShopError(404, "找不到本店的经营会话。");
  return row as Entry;
}

/** 读取当前范围的已归档或活跃目录，置顶优先，时间相同时以标识稳定排序。 */
export function listHistory(owner: string, scope: string, archived: boolean = false): HistoryItem[] {
  return withShopDb(
    /** 仅单店合并工作簿目录，不读取逐轮回答或工作簿正文。 */
    (db: DatabaseSync): HistoryItem[] => {
      chatSchema(db);
      checkScope(db, owner, scope);
      const filter = archived ? " AND g.archived_at IS NOT NULL" : " AND g.archived_at IS NULL";
      const rows = db.prepare(sessions + filter).all(owner, scope) as Entry[];
      if (!isGroupScope(scope)) {
        const files = db.prepare(workbooks + filter).all(owner, scope) as Entry[];
        for (const file of files) rows.push(file);
      }
      return rows.map(item).sort(
        /** 以置顶时间、最近活动时间和编号降序排列可见目录。 */
        (a: HistoryItem, b: HistoryItem): number => (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "")
          || b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id),
      );
    },
  );
}

/** 根据已核验的单表目录行获取独立分析结果，删除后的提交只保留去重标识。 */
function workbookDetail(db: DatabaseSync, row: Entry): HistoryDetail {
  const saved = db.prepare("SELECT payload FROM b1_workbook_history WHERE id=? AND payload<>''").get(row.id);
  if (!saved) throw new ShopError(410, "这次报表查询已被删除，如需再次分析请新建查询。");
  return { ...item(row), turns: [], workbook: JSON.parse(String(saved.payload)) };
}

/** 依据提交编号查重，已删除的单表保留拒绝重放的回执。 */
function storedSubmission(db: DatabaseSync, owner: string, shop: string, requestId: string): HistoryDetail | null {
  const found = db.prepare(`SELECT w.id,g.deleted_at FROM b1_workbook_history w
    LEFT JOIN b1_session_management g ON g.session=w.id WHERE w.owner=? AND w.shop=? AND w.request_id=?`)
    .get(owner, shop, requestId);
  if (!found) return null;
  if (found.deleted_at) throw new ShopError(410, "这次报表查询已被删除，如需再次分析请新建查询。");
  return workbookDetail(db, readOwned(db, owner, shop, String(found.id)));
}

/** 重试单表请求前回看本店已交付结果，未命中时由调用方执行分析。 */
export function lookupWorkbookSubmission(owner: string, shop: string, requestId: string): HistoryDetail | null {
  return withShopDb(
    /** 在门店库中按经营者、门店和提交编号查找单表结果。 */
    (db: DatabaseSync): HistoryDetail | null => {
      chatSchema(db);
      return storedSubmission(db, owner, shop, requestId);
    },
  );
}

/** 保存单表文件名、问题和已交付结果，在同一事务内去重并仅为首次提交预约命名。 */
export function saveWorkbookHistory(input: WorkbookInput): HistoryDetail {
  const { owner, shop, requestId, fileName, question, report } = input;
  const id = randomUUID();
  const saved = writeChat(
    /** 重复提交返回原回执，首次提交在写事务内保存工作簿并预约命名。 */
    (db: DatabaseSync): HistoryDetail | null => {
      checkScope(db, owner, shop);
      if (requestId) {
        const existing = storedSubmission(db, owner, shop, requestId);
        if (existing) return existing;
      }
      const workbook = { fileName, question, report };
      db.prepare(`INSERT INTO b1_workbook_history(id,owner,shop,period,as_of,updated_at,request_id,title,payload)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(id, owner, shop, input.period, input.asOf, new Date().toISOString(),
          requestId ?? null, historyTitle(question), JSON.stringify(workbook));
      reserveTitle(db, id);
      return null;
    },
  );
  if (saved) return saved;
  startNaming(id, "workbook", question);
  return historyDetail(owner, shop, id);
}

/** 读取商户可见的业务记录，按提交顺序展示历史正文与已结束的旧追问。 */
export function historyDetail(owner: string, scope: string, id: string): HistoryDetail {
  if (!z.uuid().safeParse(id).success) throw new ShopError(400, "经营会话链接格式无效。");
  return withShopDb(
    /** 核对归属后按会话类型读取工作簿或逐轮正文，禁止向外部运行时回源。 */
    (db: DatabaseSync): HistoryDetail => {
      chatSchema(db);
      const row = readOwned(db, owner, scope, id);
      if (row.kind === "workbook") return workbookDetail(db, row);
      const detail: HistoryDetail = { ...item(row), turns: [] };
      const runs = db.prepare("SELECT id,visible,status FROM b1_runs WHERE session=? AND owner=? AND scope=? ORDER BY seq");
      for (const stored of runs.iterate(id, owner, scope)) {
        const turn: HistoryExchange = ["accepted", "running", "stopping"].includes(String(stored.status))
          ? liveExchange(db, readRun(db, String(stored.id))) : JSON.parse(String(stored.visible));
        if (turn.noteProposals) turn.noteProposals = refreshProposals(db, String(stored.id));
        if (turn.report) turn.report = projectReport(db, String(stored.id));
        // 旧题目仅作历史展示，任何轮次都不能重新挂起输入框。
        if (turn.clarification) turn.responded = true;
        detail.turns.push(turn);
      }
      if (detail.status === "expired") detail.notice = "原追问已经超时，可以从这段记录重新提问。";
      else if (row.status === "waiting") detail.notice = "旧版追问已结束，可直接输入新问题。";
      return detail;
    },
  );
}

/** 在已授权会话上执行管理操作，返回最新目录行，人工标题优先于迟到的自动命名。 */
export function manageHistory(
  owner: string, scope: string, id: string, action: z.infer<typeof historyAction>, title?: string,
): HistoryItem {
  return writeChat(
    /** 在写事务内核验当前记录，只修改本次管理动作对应的字段。 */
    (db: DatabaseSync): HistoryItem => {
      readOwned(db, owner, scope, id);
      const now = new Date().toISOString();
      db.prepare("INSERT OR IGNORE INTO b1_session_management(session) VALUES(?)").run(id);
      switch (action) {
        case "rename":
          if (!title?.trim() || title.trim().length > 72 || /[\r\n]/u.test(title))
            throw new ShopError(422, "会话名称需为 1 至 72 字的单行文字。");
          db.prepare("UPDATE b1_session_management SET display_title=?,title_state='manual' WHERE session=?")
            .run(title.trim(), id);
          break;
        case "pin":
          if (!db.prepare(`UPDATE b1_session_management SET pinned_at=coalesce(pinned_at,?)
            WHERE session=? AND archived_at IS NULL`).run(now, id).changes) throw new ShopError(409, "恢复会话后即可置顶。");
          break;
        case "unpin":
          db.prepare("UPDATE b1_session_management SET pinned_at=NULL WHERE session=?").run(id);
          break;
        case "archive":
          db.prepare("UPDATE b1_session_management SET archived_at=coalesce(archived_at,?),pinned_at=NULL WHERE session=?")
            .run(now, id);
          break;
        case "restore":
          db.prepare("UPDATE b1_session_management SET archived_at=NULL WHERE session=?").run(id);
          break;
      }
      return item(readOwned(db, owner, scope, id));
    },
  );
}

/** 先请求停止运行，再在事务内复核权限和活动状态。清理会话资料时保留共享成果的必要来源。 */
export async function deleteHistory(owner: string, scope: string, id: string): Promise<void> {
  const entry = withShopDb(
    /** 只允许当前经营者停止本范围内的业务会话。 */
    (db: DatabaseSync): Entry => {
      chatSchema(db);
      return readOwned(db, owner, scope, id);
    },
  );
  if (entry.kind === "diagnosis") await stopBeforeHistoryDeletion(owner, scope, id);
  writeChat(
    /** 停止期间可能发生门店转移或新提交，取得写锁后重新核对再清理依赖。 */
    (db: DatabaseSync): void => {
      const row = readOwned(db, owner, scope, id);
      if (row.status === "running" || db.prepare(`SELECT 1 FROM b1_runs WHERE session=?
        AND status IN ('accepted','running','stopping') LIMIT 1`).get(id))
        throw new ShopError(409, "本轮分析正在停止，请稍后再删除会话。");
      if (!isGroupScope(scope)) purgeWorkspaceSession(db, owner, scope, id);
      if (row.kind === "workbook") {
        db.prepare(`INSERT INTO b1_session_management(session,deleted_at) VALUES(?,?)
          ON CONFLICT(session) DO UPDATE SET deleted_at=excluded.deleted_at,display_title=NULL,
          title_state='deleted',pinned_at=NULL,archived_at=NULL`).run(id, new Date().toISOString());
        db.prepare("UPDATE b1_workbook_history SET title='',payload='' WHERE id=? AND owner=? AND shop=?")
          .run(id, owner, scope);
      } else {
        // 受理时已经写入门店的补录不随会话回滚，包括提问随后取消或执行失败的情况。
        db.prepare(`INSERT INTO b1_deleted_supplements(owner,shop,request_id)
          SELECT owner,scope,request_id FROM b1_runs r WHERE session=? AND owner=? AND scope=?
            AND EXISTS(SELECT 1 FROM b1_run_results WHERE run=r.id AND operation='supplement'
              AND json_extract(parameters,'$.saveToShop')=1)`).run(id, owner, scope);
        db.prepare("DELETE FROM b1_sessions WHERE id=? AND owner=? AND scope=?").run(id, owner, scope);
        db.prepare("DELETE FROM b1_session_management WHERE session=?").run(id);
      }
    },
  );
}
