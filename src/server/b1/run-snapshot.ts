/** B1 单轮经营授权与临时只读快照。业务库只在工作台访问，执行进程拿不到文件路径和门店凭据。 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, link, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { z } from "zod";
import type { B1Period } from "@/domain/b1/evidence";
import { ShopError } from "@/server/shops/http";
import { shopDataRoot, withShopDb } from "@/server/shops/store";
import { contextSchema } from "./chat-input";
import { chatSchema, digest, readRun, type Run } from "./chat-store";
import { requireDelivery } from "./run-images";
import { currentMapLocation } from "./field-investigation";
import { currentScope, isGroupScope } from "./group-scope";

/** 当前尝试可读的临时快照与统计范围。 */
export interface StoreContext {
  period: B1Period;
  asOf: string;
  shopIds: string[];
  groupKey?: string;
  dataFile: string;
}

/** 按独立的能力密钥查找当前尝试。派发前仅允许发现目录，不能读取资料或提出问题。 */
export function authorizedRun(db: DatabaseSync, token: string, listing = false): Run {
  const now = Date.now();
  const row = db.prepare(`SELECT id FROM b1_runs WHERE tool_hash=? AND status='running'
    AND until_ms>? AND deadline_ms>?`).get(digest(token), now, now);
  if (!row) throw new ShopError(403, "本轮工具授权已结束。");
  const run = readRun(db, String(row.id));
  if ((!listing && !run.thread) || !currentScope(db, run.owner, run.scope)) {
    throw new ShopError(403, "本轮工具授权无效。");
  }
  if (!currentMapLocation(db, run)) throw new ShopError(403, "本轮使用的门店位置已失效。");
  if (!listing) requireDelivery(db, run);
  return run;
}

/** 在工作台侧按受理的范围固定数据文件和查询时段，拒绝通过工具参数自行扩权。 */
export function storeContext(run: Run): StoreContext {
  if (contextSchema.parse(JSON.parse(run.input)).evidenceScope !== "store") {
    throw new ShopError(403, "本轮仅允许使用所选资料。");
  }
  return {
    period: run.period, asOf: run.as_of, shopIds: z.array(z.string()).parse(JSON.parse(run.shops)),
    groupKey: isGroupScope(run.scope) ? run.scope : undefined,
    dataFile: join(shopDataRoot(), "b1-runs", run.id + "-" + run.attempt + ".sqlite"),
  };
}

/** 首次经营查询时由独立导出进程创建快照。并发读取以首份完整文件为准，不覆盖已发布的版本。 */
export async function prepareSnapshot(run: Run, signal: AbortSignal): Promise<void> {
  const { dataFile } = storeContext(run);
  try { await access(dataFile); return; }
  catch (error) { if (!isMissing(error)) throw error; }
  const root = shopDataRoot();
  await mkdir(join(root, "b1-runs"), { recursive: true, mode: 0o700 });
  const temporary = dataFile + "." + randomUUID();
  try {
    const script = join(process.cwd(), "scripts/b1-worker/export-snapshot.mjs");
    const { stdout } = await promisify(execFile)(process.execPath, [script, "--scope", run.scope, "--out", temporary], {
      env: { NODE_ENV: "production", SHOP_DATA_DIR: root, B1_SNAPSHOT_OWNER: run.owner }, signal, timeout: 15000, maxBuffer: 65536,
    });
    const result = z.object({ scope: z.string() }).parse(JSON.parse(stdout));
    if (result.scope !== run.scope) throw new ShopError(403, "经营范围已经变化。");
    try { await link(temporary, dataFile); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
  } finally { await rm(temporary, { force: true }); }
}

/** 目录首次使用前或并发回收后，缺少文件属于正常情况。 */
function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** 领取任务时回收失租或终结尝试的文件，包括异常退出遗留的临时库。不扫描业务资料目录。 */
export async function cleanupSnapshots(): Promise<void> {
  await cleanupNativeStates();
  const dir = join(shopDataRoot(), "b1-runs");
  let files: string[];
  try { files = await readdir(dir); }
  catch (error) { if (isMissing(error)) return; throw error; }
  if (!files.length) return;
  const expired = withShopDb(
    /** 仅清理抽样时已有且数据库已撤权的尝试，新领取的尝试使用独立路径。 */
    (db: DatabaseSync): string[] => {
      chatSchema(db);
      const active = db.prepare("SELECT 1 FROM b1_runs WHERE id=? AND attempt=? AND tool_hash IS NOT NULL AND until_ms>? AND deadline_ms>?");
      const stale = [], now = Date.now();
      for (const file of files) {
        const match = /^([0-9a-f-]{36})-(\d+)\.(?:datasets|sqlite(?:\.[0-9a-f-]{36}(?:-journal)?)?)$/.exec(file);
        if (match && !active.get(match[1], Number(match[2]), now, now)) stale.push(file);
        if (stale.length >= 32) break;
      }
      return stale;
    },
  );
  for (const file of expired) await rm(join(dir, file), { force: true, recursive: file.endsWith(".datasets") });
}

/** 先枚举目录再核对授权，避免与新领取并发时误删。丢失关联、删除会话和崩溃遗留都可重试清理。 */
async function cleanupNativeStates(): Promise<void> {
  const root = join(shopDataRoot(), "b1-threads");
  let keys: string[];
  try { keys = await readdir(root); }
  catch (error) { if (isMissing(error)) return; throw error; }
  if (!keys.length) return;
  const expired = withShopDb(
    /** 上一成功状态只读，当前尝试写入另一个新目录。事务提交前两者都必须保留。 */
    (db: DatabaseSync): string[] => {
      chatSchema(db);
      const retained = db.prepare(`SELECT 1 FROM b1_native_states n JOIN b1_runs r ON n.run=r.id
        WHERE n.storage=? AND (r.status IN ('running','stopping') OR EXISTS
          (SELECT 1 FROM b1_session_context c WHERE c.run=r.id AND c.session=r.session))`);
      const stale = [];
      for (const key of keys) {
        if (z.uuid().safeParse(key).success && !retained.get(key)) stale.push(key);
        if (stale.length >= 32) break;
      }
      return stale;
    },
  );
  for (const key of expired) await rm(join(root, key), { recursive: true, force: true, maxRetries: 2 });
}
