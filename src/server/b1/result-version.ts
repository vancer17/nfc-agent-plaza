/** B1 成果版号。通用文件和固定报告共用登记事务中的版本查询，补件沿用原登记。 */
import type { DatabaseSync } from "node:sqlite";
import type { Run } from "./chat-store";
import { validExport } from "./workspace-purge";

/** 单个交付文件使用完整文件名。报告按标题计版，明细缺件待补时也预留工作簿版号。 */
type Delivery = { fileName: string } | { reportTitle: string; workbook: boolean };

/** 在插入原件的同一写事务内分配版号。只计当前会话和可见的本店文件，固定报告还沿用同店报告序列。 */
export function nextResultVersion(db: DatabaseSync, run: Run, delivery: Delivery): number {
  const report = "reportTitle" in delivery ? delivery.reportTitle : null;
  const file = "fileName" in delivery ? delivery.fileName : delivery.workbook ? delivery.reportTitle + ".xlsx" : null;
  // 同一轮的文件可能尚未提交，须计入本会话。其他会话的通用成果须已显式共享且仍可读取。
  const highest = db.prepare(`SELECT MAX(version) n FROM (
    SELECT i.version FROM b1_workspace_items i
      WHERE i.owner=:owner AND i.shop=:shop AND i.kind='result' AND (
        (i.title=:file AND (i.sessionId=:session OR (i.scope='shop' AND ${validExport}))) OR
        (i.origin LIKE 'b1-report/%' AND i.title IN (:report||'.html',:report||'.xlsx')))
    UNION ALL
    SELECT p.version FROM b1_run_reports p JOIN b1_runs r ON r.id=p.run
      WHERE r.owner=:owner AND r.scope=:shop AND (
        (:report IS NOT NULL AND json_extract(p.recipe,'$.title')=:report) OR
        (r.session=:session AND p.workbook_id IS NOT NULL AND json_extract(p.recipe,'$.title')||'.xlsx'=:file))
    )`).get({ owner: run.owner, shop: run.scope, session: run.session, file, report });
  return Number(highest?.n ?? 0) + 1;
}
