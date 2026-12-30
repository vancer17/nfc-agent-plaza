/** B1 现场工具联测。用隔离的店铺、实际工作区和真实租约运行工具，不伪造工作台回执。 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import type { FieldEvidence } from "@/domain/b1/chat";
import type { Job } from "@/domain/b1/execution";
import { fixtureProcessorId } from "@/test/b1-processor";
import { acceptChatRun } from "@/server/b1/chat-runs";
import { claimJob, controlRun } from "@/server/b1/chat-execution";
import { chatContext } from "@/server/b1/group-scope";
import { saveWorkspaceUpload } from "@/server/b1/workspace-store";
import { createShop, withShopDb } from "@/server/shops/store";

export const fieldOwner = "field-owner";

/** 构造一次独立运行所需的店铺环境，不依赖模型服务或线上目录。 */
export function fieldShop(): { shop: string; close: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "b1-run-field-"));
  vi.stubEnv("SHOP_DATA_DIR", dir);
  vi.stubEnv("DEMO_MERCHANT_OWNER", fieldOwner);
  vi.stubEnv("B1_WORKER_TOKEN", randomBytes(32).toString("hex"));
  vi.stubEnv("B1_OSM_FALLBACK", "0");
  for (const key of ["B1_BAIDU_SERVER_AK", "B1_AMAP_WEB_KEY",
    "AMAP_WEB_SERVICE_KEY", "AMAP_MAPS_API_KEY", "B1_TENCENT_MAP_KEY", "TENCENT_MAP_KEY"]) {
    vi.stubEnv(key, "");
  }
  const shop = createShop(fieldOwner, { name: "样例餐厅一店", category: "restaurant" }).merchant.id;
  return {
    shop,
    /** 释放本次用例的文件、数据库和模拟服务。 */
    close(): void {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 工作进程持有的票据与业务会话编号，避免测试从展示记录反查凭证。 */
export type FieldJob = Job & { sessionId: string };

/** 通过真实业务受理和派发流程取得一次有效的工具调用授权。 */
export function startField(shop: string, input: object, group?: string): FieldJob {
  const scope = chatContext(new Request("https://example.test/runs?scopeKey=" + group), group ? undefined : shop);
  const run = acceptChatRun({ processorId: fixtureProcessorId(), message: "核查现场资料", ...input }, scope, randomUUID());
  const job = claimJob();
  if (!job || job.runId !== run.runId) throw new Error("未领到本次测试任务。");
  controlRun({ op: "report", runId: job.runId, attempt: job.attempt, ticket: job.ticket, eventKey: 1,
    event: { kind: "started", thread: randomUUID(), turn: randomUUID() } });
  return { ...job, sessionId: run.sessionId };
}

/** 提交工作区私有原件并在受理事务中实际绑定草稿，方便验证删除和归属。 */
export async function fieldUpload(
  shop: string, file: File, scope: "selectedFiles" | "store",
): Promise<{ job: FieldJob; id: string }> {
  const draftId = randomUUID();
  const item = await saveWorkspaceUpload(fieldOwner, shop, { draftId }, file, "session", randomUUID());
  const job = startField(shop, { draftId, workspaceFileIds: [item.id], evidenceScope: scope });
  return { job, id: item.id };
}

/** 读取实际调用登记的业务依据，不从工具返回的模型文本拼装浏览器链接。 */
export function lastEvidence(job: Job): FieldEvidence {
  return withShopDb(
    /** 只在本次运行的成功记录中取最后一份证据。 */
    (db: DatabaseSync): FieldEvidence => {
      const row = db.prepare("SELECT payload FROM b1_run_evidence WHERE run=? ORDER BY rowid DESC LIMIT 1").get(job.runId);
      if (!row) throw new Error("本轮未登记现场证据。");
      return JSON.parse(String(row.payload));
    },
  );
}

/** 提交业务终态，允许同一经营者开始下一轮，并使旧的工具授权失效。 */
export function finishField(job: Job): void {
  controlRun({ op: "report", runId: job.runId, attempt: job.attempt, ticket: job.ticket, eventKey: 2,
    event: { kind: "done", text: "资料核对完成。" } });
}
