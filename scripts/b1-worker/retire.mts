#!/usr/bin/env node
/** B1 实验会话退役命令。默认只读盘点。演练和执行均先做 SQLite 在线备份，再在独立恢复副本验证。 */
import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { z } from "zod";
import { blocked, deletionIntent, protectedAssets, retire, revoke, sessions, verify, type LegacySession } from "./retire-store.mts";

/** 旧服务只能由操作人显式指定，不复用新服务的配置或令牌。 */
interface Remote { origin: string; token: string }

/** 将缺少参数、非本地明文地址和重用目录拒绝在任何写操作之前。 */
function options(): { path: string; ids: string[]; directory?: string; apply: boolean; remote?: Remote } {
  const { values } = parseArgs({ options: {
    /** 必须显式指定已存在的门店数据库，不读取默认数据目录。 */
    db: { type: "string" },
    /** 可重复提供，永远不支持按门店或通配符批量删除。 */
    session: { type: "string", multiple: true },
    /** 在全新私有目录中备份、恢复并演练，绝不联系旧服务。 */
    rehearse: { type: "string" },
    /** 指定全新备份目录，授权执行同一份经过演练的清单。 */
    apply: { type: "string" },
    /** 旧服务的可信源，不含 API 路径和鉴权信息。 */
    endpoint: { type: "string" },
    /** 仅从独立令牌文件读取旧服务凭据。 */
    "token-file": { type: "string" },
  } });
  const { db, apply, rehearse, endpoint } = values, tokenFile = values["token-file"];
  const ids = [...new Set(z.array(z.uuid()).parse(values.session ?? []))];
  const directory = apply ?? rehearse;
  if (!db || !isAbsolute(db) || !statSync(db).isFile() || (apply !== undefined && rehearse !== undefined)
    || (directory !== undefined && (!isAbsolute(directory) || !ids.length))) throw new Error("arguments");
  let remote: Remote | undefined;
  if (endpoint !== undefined || tokenFile !== undefined) {
    if (!apply || !endpoint || !tokenFile || !isAbsolute(tokenFile) || !statSync(tokenFile).isFile()) throw new Error("remote-options");
    const url = new URL(endpoint);
    const local = url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if ((!local && url.protocol !== "https:") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error("remote-origin");
    }
    const token = readFileSync(tokenFile, "utf8").trim();
    if (!token || /\s/u.test(token)) throw new Error("credential");
    remote = { origin: url.origin, token };
  }
  return { path: db, ids, directory, apply: Boolean(apply), remote };
}

/** 检查恢复库中的会话绑定与业务资产数量，演练不使用生产库连接写入。 */
async function restoreCopy(source: DatabaseSync, directory: string): Promise<DatabaseSync> {
  mkdirSync(directory, { mode: 0o700 });
  const file = join(directory, "before.sqlite"), restored = join(directory, "restore.sqlite");
  await backup(source, file);
  const snapshot = new DatabaseSync(file, { readOnly: true });
  try {
    verify(snapshot);
    await backup(snapshot, restored);
  } finally { snapshot.close(); }
  const copy = new DatabaseSync(restored);
  try {
    verify(copy);
    if (JSON.stringify(protectedAssets(source)) !== JSON.stringify(protectedAssets(copy))
      || JSON.stringify([...sessions(source)]) !== JSON.stringify([...sessions(copy)])) {
      throw new Error("restore-mismatch");
    }
    return copy;
  } catch (error) {
    copy.close();
    throw error;
  }
}

/** 只调用既有的会话快照、停止和删除入口，不允许服务重定向或无限等待。 */
async function request(remote: Remote, path: string, method: "GET" | "POST" | "DELETE"): Promise<Response> {
  return fetch(remote.origin + "/api" + path, {
    method, redirect: "error", signal: AbortSignal.timeout(8000),
    headers: { Authorization: "Bearer " + remote.token, "Content-Type": "application/json" },
    body: method === "POST" ? "{}" : undefined,
  });
}

/** 远端删除前核对线程和数据源，拒绝不明 404、错实例与未确认的异步删除，不把异常响应写进日志。 */
async function removeRemote(db: DatabaseSync, remote: Remote | undefined, session: LegacySession): Promise<string | null> {
  const { upstream, datasource, active } = session;
  if (!upstream) return null;
  if (!remote) return "missing-remote";
  if (!/^[\w-]{1,160}$/.test(upstream)) return "invalid-upstream";
  const path = "/sessions/" + encodeURIComponent(upstream);
  const needsStop = active && !active.startsWith("note-");
  try {
    const response = await request(remote, path + (needsStop ? "/snapshot?limit=25" : "/snapshot?limit=1"), "GET");
    if (response.status === 404 && deletionIntent(db, session, remote.origin, false)) return null;
    if (!response.ok) return "snapshot-" + response.status;
    const snapshot = z.object({
      session: z.object({ id: z.string(), datasource_id: z.string() }),
      chats: z.array(z.object({ id: z.string(), session_id: z.string() })),
    }).parse(await response.json());
    if (snapshot.session.id !== upstream || snapshot.session.datasource_id !== datasource) return "remote-mismatch";
    if (needsStop) {
      const matched = snapshot.chats.some(
        /** 不能用陈旧的活动编号停止其他远端会话或非本轮任务。 */
        (chat: { id: string; session_id: string }): boolean => chat.id === active && chat.session_id === upstream,
      );
      if (!matched) return "unverified-active-chat";
      const query = new URLSearchParams({ session_id: upstream, chat_id: active });
      const stop = await request(remote, "/console/chat/stop?" + query, "POST");
      // 原生追问可能已经过期或被停止。仍须通过同一会话的删除和消失核验才能清理本地记录。
      if (!stop.ok && stop.status !== 404 && stop.status !== 409) return "stop-" + stop.status;
    }
    deletionIntent(db, session, remote.origin, true);
    const removed = await request(remote, path, "DELETE");
    if (!removed.ok && removed.status !== 404) return "delete-" + removed.status;
    const check = await request(remote, path + "/snapshot?limit=1", "GET");
    return check.status === 404 ? null : "remote-not-confirmed";
  } catch { return "remote-unavailable"; }
}

/** 每一步记录单独的会话编号和无敏感信息的状态码，中断后由操作人按未完成的编号重跑。 */
function journal(directory: string, session: string, state: string): void {
  const line = JSON.stringify({ session, state, at: new Date().toISOString() });
  appendFileSync(join(directory, "journal.ndjson"), line + "\n", { mode: 0o600, flush: true });
  console.info(line);
}

/** 无写入参数时只展示会话编号和资产计数。执行时先验证副本，再逐个撤权并向旧服务请求删除。 */
async function main(): Promise<void> {
  process.umask(0o077);
  const { path, ids, directory, apply, remote } = options();
  const db = new DatabaseSync(path, { readOnly: !apply, enableForeignKeyConstraints: true });
  let restored: DatabaseSync | undefined;
  try {
    verify(db);
    const all = sessions(db);
    const selected = ids.length ? ids : [...all.keys()];
    console.info(JSON.stringify({ mode: apply ? "apply" : directory ? "rehearse" : "inventory",
      total: all.size, selected: selected.length, assets: protectedAssets(db) }));
    for (const id of selected) {
      const item = all.get(id);
      console.info(JSON.stringify(item ? { session: id, group: item.owner.startsWith("b1:all:"),
        remote: Boolean(item.upstream), blocker: blocked(db, item) } : { session: id, blocker: "not-legacy" }));
    }
    if (!directory) return;
    restored = await restoreCopy(db, directory);
    for (const id of selected) journal(directory, id, "pending");
    for (const id of selected) {
      const item = all.get(id);
      let reason: string | null = item ? blocked(restored, item) : "not-legacy";
      if (!reason && item) {
        let step = "rehearsal-failed";
        try {
          revoke(restored, item);
          retire(restored, item);
          if (apply) {
            step = "revoke-failed";
            revoke(db, item);
            journal(directory, id, "revoked");
            reason = await removeRemote(db, remote, item);
            if (!reason) {
              step = "local-cleanup-failed";
              journal(directory, id, item.upstream ? "remote-deleted" : "no-remote");
              retire(db, item);
            }
          }
        } catch { reason = step; }
      }
      if (reason) process.exitCode = 2;
      journal(directory, id, reason ?? (apply ? "removed" : "rehearsed"));
    }
    verify(restored);
    if (apply) verify(db);
    console.info(JSON.stringify({ assets: protectedAssets(apply ? db : restored), remaining: sessions(apply ? db : restored).size }));
  } finally {
    restored?.close();
    db.close();
  }
}

try { await main(); }
catch (error) {
  console.error("退役未完成。请核对绝对路径、授权清单、全新备份目录和数据库完整性。", error instanceof Error ? error.name : "unknown");
  process.exitCode = 1;
}
