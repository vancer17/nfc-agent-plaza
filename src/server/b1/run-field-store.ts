/** B1 现场资料版本。处理时复核轮次授权，浏览器回看时按实际证据和当前门店归属核对文件。 */
import type { DatabaseSync } from "node:sqlite";
import type { FieldEvidence } from "@/domain/b1/chat";
import type { DatasetResult } from "./dataset";
import type { readOriginal } from "./run-materials";

/** 每次取证提供有界的数据回执，浏览器使用的核验链接仅保留在独立的证据对象中。 */
export interface FieldResult extends DatasetResult {
  evidence: FieldEvidence;
}

/** 不可变的现场资料版本。命中识别或评价缓存时只复核授权，无需再次读取原件。 */
export interface FieldFile extends ReturnType<typeof readOriginal> {
  /** 每次读写缓存时在同一事务中验证当前租约和文件。 */
  check: (db: DatabaseSync) => void;
}

/** 下载照片或查阅评价时，必须有当前单店会话实际引用该版本的记录，并且原件仍可访问。 */
export function referencedFile(
  db: DatabaseSync, owner: string, shop: string, session: string, kind: "photo" | "reviews", id: string, file: string,
): boolean {
  const key = kind === "photo" ? "$.photoId" : "$.datasetId";
  return Boolean(db.prepare(`SELECT 1 FROM b1_sessions s
    JOIN shops h ON h.id=s.scope AND h.owner=s.owner
    JOIN b1_runs r ON r.session=s.id AND r.owner=s.owner AND r.scope=s.scope
    JOIN b1_run_evidence e ON e.run=r.id
    JOIN b1_workspace_items w ON w.id=? AND w.owner=s.owner AND w.shop=s.scope
    WHERE s.id=? AND s.owner=? AND s.scope=? AND (w.scope='shop' OR w.sessionId=s.id)
      AND json_extract(e.payload,'$.kind')=? AND json_extract(e.payload,?)=? LIMIT 1`)
    .get(file, session, owner, shop, kind, key, id));
}
