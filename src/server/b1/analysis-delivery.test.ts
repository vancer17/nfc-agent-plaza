// @vitest-environment node
/** B1 成果交付联测。通过真实工作目录、内部接口和门店库验证计量、回执及版本。 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { mkdir, readdir, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import ExcelJS from "exceljs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { POST } from "@/app/api/internal/b1/analysis/route";
import { analysisCommand, productHeader } from "@/domain/b1/analysis";
import { storeToolHeader } from "@/domain/b1/execution";
import { workspaceFileLimit } from "@/domain/b1/workspace";
import { withShopDb } from "@/server/shops/store";
import { fieldOwner, fieldShop, fieldUpload, finishField, startField, type FieldJob } from "@/test/run-field";
import { analyzeFiles } from "./analysis-worker";
import type { ToolReply } from "./app-server-protocol";
import { controlRun } from "./chat-execution";
import { runTool } from "./run-tools";
import { getWorkspaceAttachments } from "./workspace-store";

vi.mock("@/server/merchant-context",
  /** 仅替换商户登录解析，门店和资料的授权仍由工作台核对。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);

const origin = "http://127.0.0.1:3189";
const requests: string[] = [];
let shop: string, close: () => void, work: string, token: string, loseReply: boolean;
beforeEach(
  /** 只替换传输层，模拟工作台已提交但调用方未收到响应的情况。 */
  (): void => {
    ({ shop, close } = fieldShop());
    work = mkdtempSync(join(z.string().parse(process.env.SHOP_DATA_DIR), "work-"));
    token = z.string().parse(process.env.B1_WORKER_TOKEN);
    loseReply = false;
    requests.length = 0;
    vi.stubGlobal("fetch",
      /** 二进制请求原样交给工作台，记录重试时有无重复上传。 */
      async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
        const request = new Request(input, init);
        const binary = request.headers.has(productHeader);
        requests.push(binary ? "deliver" : analysisCommand.parse(await request.clone().json()).action.op);
        const response = await POST(request);
        if (loseReply && binary && response.ok) {
          loseReply = false;
          await response.body?.cancel();
          throw new TypeError("交付回执丢失");
        }
        return response;
      },
    );
  },
);
afterEach(
  /** 清除传输替身和临时门店内的全部工作文件。 */
  (): void => close(),
);

/** 与模型相同，只提供工作目录中的文件名。 */
function submit(job: FieldJob, outputName: string, callId: string = randomUUID()): Promise<ToolReply> {
  return analyzeFiles({ origin, token }, job.access, callId, { outputName }, AbortSignal.timeout(15000),
    { input: join(work, "input"), work });
}

/** 工具全部结束时，预留回执空间应已按实际用量退还。 */
function checkSettled(job: FieldJob, failed: number): void {
  withShopDb(
    /** 对照每笔调用的输入和回执字节数，核验本轮总账和执行位。 */
    (db: DatabaseSync): void => {
      expect(db.prepare("SELECT 1 FROM b1_run_tools WHERE run=? AND result IS NULL").get(job.runId)).toBeUndefined();
      const totals = db.prepare(`SELECT sum(ended_ms IS NULL) pending, sum(outcome='failed') failed,
        sum(input_bytes+output_bytes) used FROM b1_run_computations WHERE run=?`).get(job.runId);
      expect(totals).toMatchObject({ pending: 0, failed });
      expect(db.prepare("SELECT tool_bytes FROM b1_run_resources WHERE run=?").get(job.runId)?.tool_bytes).toBe(totals?.used);
    },
  );
}

it("本地取件和工作台校验累计失败四次后仍能继续经营查询",
  /** 缺失与超限在本地拒绝，公式与损坏的文档进入真实校验器。 */
  async (): Promise<void> => {
    const job = startField(shop, {});
    await writeFile(join(work, "超限.txt"), "");
    await truncate(join(work, "超限.txt"), workspaceFileLimit + 1);
    const book = new ExcelJS.Workbook();
    book.addWorksheet("汇总").getCell("A1").value = { formula: "1+2", result: 3 };
    await book.xlsx.writeFile(join(work, "公式.xlsx"));
    await writeFile(join(work, "损坏.xlsx"), "不是工作簿");
    for (const name of ["缺失.txt", "超限.txt", "公式.xlsx", "损坏.xlsx"]) {
      expect((await submit(job, name)).success, name).toBe(false);
    }
    expect(requests).toEqual(["deliver", "deliver"]);
    checkSettled(job, 2);
    expect(await runTool(job.access, randomUUID(), { kind: "search", name: "目录", input: { query: "" } },
      AbortSignal.timeout(10000))).toContain("检索到 0 份资料");
    finishField(job);
  },
);

/** 从交付工具实际收到的回执取得可下载文件编号和版本。 */
function artifact(reply: ToolReply): { id: string; version: number } {
  expect(reply.success).toBe(true);
  const item = z.object({ id: z.uuid(), version: z.int() });
  return z.object({ data: z.object({ artifacts: z.tuple([item]) }) }).parse(JSON.parse(reply.text)).data.artifacts[0];
}

it("丢失回执只查询一次，同轮同件重复提交不增加版本，改件和新轮各增加一版",
  /** 同一调用编号不能换件，既有版本应能分别下载。 */
  async (): Promise<void> => {
    const job = startField(shop, {});
    const name = "库存.txt", callId = randomUUID();
    await writeFile(join(work, name), "库存 10");
    loseReply = true;
    const first = artifact(await submit(job, name, callId));
    expect(requests).toEqual(["deliver", "receipt"]);
    expect(artifact(await submit(job, name))).toEqual(first);
    await writeFile(join(work, name), "库存 20");
    expect((await submit(job, name, callId)).success).toBe(false);
    const second = artifact(await submit(job, name));
    checkSettled(job, 0);
    finishField(job);
    const next = startField(shop, { sessionId: job.sessionId });
    const third = artifact(await submit(next, name));
    finishField(next);
    expect([first.version, second.version, third.version]).toEqual([1, 2, 3]);
    const files = getWorkspaceAttachments(fieldOwner, shop, { sessionId: job.sessionId }, [first.id, second.id, third.id]);
    expect(files.map(
      /** 按原件编号区分每一次交付。 */
      (file: (typeof files)[number]): string => file.bytes.toString(),
    )).toEqual(["库存 10", "库存 20", "库存 20"]);
  },
);

it("装载已获准但执行进程失联时，轮次终态结清挂起的预留",
  /** 仅发起装载，模拟进程来不及报告装载结果。 */
  async (): Promise<void> => {
    const { job, id } = await fieldUpload(shop, new File(["库存 10"], "库存.txt"), "store");
    const fileIds = [id], payload = JSON.stringify({ fileIds });
    const response = await POST(new Request(origin + "/api/internal/b1/analysis", {
      method: "POST", headers: { Authorization: "Bearer " + token, [storeToolHeader]: job.access },
      body: JSON.stringify({ callId: randomUUID(), fileIds, action: { op: "start" },
        bytes: Buffer.byteLength(payload), digest: createHash("sha256").update(payload).digest("hex") }),
    }));
    expect(response.ok).toBe(true);
    controlRun({ op: "report", runId: job.runId, attempt: job.attempt, ticket: job.ticket, eventKey: 2,
      event: { kind: "failed", reason: "runtime" } });
    checkSettled(job, 1);
  },
);

it.each(["暂存中止", "发布后失联"])("%s时，已开放文件的依赖不能被错误结算为未读",
  /** 在发布前停止，或丢弃发布后的确认请求。前者应退还额度，后者必须停止本轮。 */
  async (failure: string): Promise<void> => {
    const { job, id } = await fieldUpload(shop, new File(["库存 10"], "库存.txt"), "store");
    const input = join(work, "input"), controller = new AbortController();
    await mkdir(input);
    const transport = fetch;
    vi.stubGlobal("fetch",
      /** 直接转交正常请求，包括已经取消后的独立失败结算。 */
      async (url: Request | string | URL, init?: RequestInit): Promise<Response> => {
        const { action } = analysisCommand.parse(JSON.parse(String(init?.body)));
        if (action.op === "finish" && action.result.ok) throw new Error("工作台失联");
        const response = await transport(url, init);
        if (action.op === "ready" && failure === "暂存中止") controller.abort();
        return response;
      },
    );
    const task = analyzeFiles({ origin, token }, job.access, randomUUID(), { fileIds: [id] }, controller.signal, { input, work });
    if (failure === "暂存中止") {
      await expect(task).rejects.toMatchObject({ name: "AbortError" });
      expect(await readdir(input)).toEqual([]);
      checkSettled(job, 1);
    } else {
      await expect(task).rejects.toThrow("工作台失联");
      expect(await readdir(input)).toHaveLength(1);
      expect(requests).toEqual(["start", "read", "ready"]);
    }
    controlRun({ op: "report", runId: job.runId, attempt: job.attempt, ticket: job.ticket, eventKey: 2,
      event: { kind: "failed", reason: "runtime" } });
    checkSettled(job, 1);
  },
);
