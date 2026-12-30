/** B1 会话成果登记。只接收已通过平台内容校验的文件，绑定实际来源并发布可下载版本。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { workspaceFileLimit } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import type { Product } from "./analysis-product";
import { publish, type Run } from "./chat-store";
import { insertWorkspaceItem, workspaceStorageSchema } from "./workspace-storage";

/** 固定当前会话、来源和同名版本。含临时许可的资料不能转成可下载成果。 */
export function storeExports(db: DatabaseSync, run: Run, products: Product[]): { id: string; title: string; version: number }[] {
  if (db.prepare(`SELECT 1 FROM b1_runs r WHERE id=? AND ((json_extract(input,'$.images') IS NOT NULL
      AND json_extract(input,'$.imageScope') IS NOT 'session')
    OR json_extract(input,'$.location') IS NOT NULL OR json_extract(input,'$.captureText') IS NOT NULL
    OR json_extract(input,'$.replyTo') IS NOT NULL OR EXISTS(SELECT 1 FROM b1_run_computations
       WHERE run=r.id AND operation IN ('locate','area','place','walk')))`).get(run.id)) throw new ShopError(403, "本轮包含临时资料，不能导出。");
  // 首次对话可直接依据口述数字生成成果，此时尚未上传或浏览过任何资料。
  workspaceStorageSchema(db);
  const records = [];
  for (const { title, mime, bytes } of products) {
    if (!bytes.length || bytes.length > workspaceFileLimit) throw new ShopError(413, "成果文件过大。");
    const last = db.prepare(`SELECT MAX(version) n FROM b1_workspace_items
      WHERE owner=? AND shop=? AND sessionId=? AND title=? AND kind='result'`).get(run.owner, run.scope, run.session, title);
    const version = Number(last?.n ?? 0) + 1;
    const id = insertWorkspaceItem(db, run.owner, run.scope, { title, mime, bytes, version,
      sessionId: run.session, turnId: run.turn_id, origin: "b1-analysis/" + randomUUID(), kind: "result", scope: "session" });
    // 固化交付时已提供的内容及其来源闭包。仅在目录出现的标题仍受上下文授权约束。
    db.prepare(`INSERT INTO b1_analysis_sources(item,source,version)
      SELECT ?,file,version FROM b1_run_context_files WHERE run=? AND content=1
      UNION SELECT ?,s.source,s.version FROM b1_analysis_sources s
        JOIN b1_run_context_files c ON c.file=s.item WHERE c.run=? AND c.content=1`).run(id, run.id, id, run.id);
    publish(db, run, { type: "source", source: { id, fileId: id, fileName: title, version,
      generated: true, name: "分析成果", summary: "已保存至本会话的资料空间。" } });
    records.push({ id, title, version });
  }
  return records;
}
