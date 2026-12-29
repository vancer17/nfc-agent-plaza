/** 经营快照测试通过实际的受理、领取和启动回执取得单次授权。 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { claimJob, controlRun } from "@/server/b1/chat-execution";
import { fixtureProcessorId } from "@/test/b1-processor";
import { acceptChatRun } from "@/server/b1/chat-runs";
import { groupScopeKey } from "@/server/b1/group-snapshot";
import { authorizedRun, storeContext } from "@/server/b1/run-snapshot";
import { withShopDb } from "@/server/shops/store";

/** 固定授权范围和业务时段，只向本尝试的临时目录填充测试观测。 */
export function startStore(owner: string, shopIds: string[], asOf: string): { token: string; file: string } {
  vi.stubEnv("B1_WORKER_TOKEN", randomBytes(32).toString("hex"));
  const scope = shopIds.length === 1 ? shopIds[0] : groupScopeKey(owner, shopIds);
  const run = acceptChatRun({ processorId: fixtureProcessorId(), message: "核对经营资料", asOf, period: "week" }, { owner, scope, shopIds }, randomUUID());
  const job = claimJob();
  if (!job || job.runId !== run.runId) throw new Error("未领到本次测试任务。");
  controlRun({ op: "report", runId: job.runId, attempt: job.attempt, ticket: job.ticket, eventKey: 1,
    event: { kind: "started", thread: randomUUID(), turn: randomUUID() } });
  const file = withShopDb(
    /** 从实际有效的授权中解析快照路径。 */
    (db: DatabaseSync): string => storeContext(authorizedRun(db, job.access)).dataFile,
  );
  mkdirSync(dirname(file), { recursive: true });
  return { token: job.access, file };
}
