// @vitest-environment node
/** B1 同名交付联测。通过实际工作簿交付和报告生成检查资料空间中的原件、版号及补件。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import ExcelJS from "exceljs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { fieldOwner as owner, fieldShop, finishField, startField, type FieldJob } from "@/test/run-field";
import { writeChat } from "./chat-store";
import { deleteHistory } from "./history";
import { runAnalysis } from "./run-analysis";
import { repairReport } from "./run-report";
import { runTool } from "./run-tools";
import { getWorkspaceAttachments, listWorkspace, saveWorkspaceUpload, shareWorkspaceItem } from "./workspace-store";

vi.mock("@/server/merchant-context",
  /** 仅替换商户身份解析。实际资料权限和工具回执由独立的临时门店库核查。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);

let shop: string, close: () => void, orders: string;
const signal = new AbortController().signal;
beforeEach(
  /** 保存可汇总的真实资料，分组汇总可以让报告同时交付主文件和明细。 */
  async (): Promise<void> => {
    ({ shop, close } = fieldShop());
    const file = new File(["渠道,销量\n线上,8\n门店,5\n"], "订单.csv");
    orders = (await saveWorkspaceUpload(owner, shop, {}, file, "shop", randomUUID())).id;
  },
);
afterEach(
  /** 清除门店目录和环境变量。 */
  (): void => close(),
);

/** 通过工作台的通用文件交付入口取得已登记的成果编号和版号。 */
async function deliver(job: FieldJob, quantity: number = 13): Promise<{ id: string; version: number }> {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("销量").addRows([["合计"], [quantity]]);
  const response = await runAnalysis(job.access, { callId: randomUUID(), fileIds: [], digest: "a".repeat(64), bytes: 120,
    action: { op: "deliver", title: "周报.xlsx" } }, signal, Buffer.from(await book.xlsx.writeBuffer()));
  const artifact = z.object({ id: z.uuid(), version: z.int().positive() });
  return z.object({ data: z.object({ artifacts: z.array(artifact) }) }).parse(await response.json()).data.artifacts[0];
}

/** 使用同轮数据集计算结果生成带明细的固定报告。 */
async function report(job: FieldJob): Promise<number> {
  const opened = await runTool(job.access, randomUUID(), { kind: "file", name: "读取订单", input: { id: orders } }, signal);
  const catalog = z.object({ data: z.object({ sheets: z.array(z.object({ datasetId: z.uuid() })) }) }).parse(JSON.parse(opened));
  const datasetId = catalog.data.sheets[0].datasetId;
  const sum = await runTool(job.access, randomUUID(), { kind: "aggregate_dataset", name: "渠道销量",
    input: { datasetId, metric: { kind: "sum", field: "c2" }, groupBy: ["c1"] } }, signal);
  const { resultId } = z.object({ resultId: z.uuid() }).parse(JSON.parse(sum));
  const receipt = await runTool(job.access, randomUUID(), { kind: "report", name: "生成周报",
    input: { title: "周报", sections: [{ resultId }] } }, signal);
  const { version, downloads } = z.object({ version: z.int().positive(), downloads: z.array(z.string()) }).parse(JSON.parse(receipt));
  expect(downloads).toContain("Excel 明细");
  return version;
}

it.each(["固定报告", "通用工作簿"])("同轮先交付%s，同名文件分别可下载且报告主件沿用明细版号",
  /** 同一轮尚未结束时也应识别刚登记的版号。 */
  async (first: string): Promise<void> => {
    const job = startField(shop, {}), ctx = { sessionId: job.sessionId };
    const fixedFirst = first === "固定报告";
    const one = fixedFirst ? await report(job) : (await deliver(job)).version;
    const two = fixedFirst ? (await deliver(job)).version : await report(job);
    finishField(job);
    expect([one, two]).toEqual([1, 2]);
    expect(listWorkspace(owner, shop, ctx, "session", "周报.html")).toMatchObject([{ version: fixedFirst ? 1 : 2 }]);
    const files = listWorkspace(owner, shop, ctx, "session", "周报.xlsx");
    expect(files).toHaveLength(2);
    expect([files[0].version, files[1].version].sort()).toEqual([1, 2]);
    const [a, b] = getWorkspaceAttachments(owner, shop, ctx, [files[0].id, files[1].id]);
    expect(a.bytes.equals(b.bytes)).toBe(false);
  },
);

it("固定报告缺少明细时仍占用原版号，补件不会覆盖下一轮的同名成果",
  /** 删掉原件但保留报告登记，补齐时复核原编号和字节。 */
  async (): Promise<void> => {
    const job = startField(shop, {}), ctx = { sessionId: job.sessionId };
    expect(await report(job)).toBe(1);
    finishField(job);
    const [original] = listWorkspace(owner, shop, ctx, "session", "周报.xlsx");
    const [saved] = getWorkspaceAttachments(owner, shop, ctx, [original.id]);
    writeChat(
      /** 模拟明细的资料记录丢失。 */
      (db: DatabaseSync): void => { db.prepare("DELETE FROM b1_workspace_items WHERE id=?").run(original.id); },
    );
    const next = startField(shop, ctx);
    const product = await deliver(next);
    finishField(next);
    expect(product.version).toBe(2);
    const repaired = await repairReport({ owner, shop, ...ctx, turnId: z.uuid().parse(original.turnId) }, signal);
    expect(repaired).toMatchObject({ excel: true, version: 1 });
    const [before, after] = getWorkspaceAttachments(owner, shop, ctx, [original.id, product.id]);
    expect(before.bytes.equals(saved.bytes)).toBe(true);
    expect(after.bytes.equals(saved.bytes)).toBe(false);
  },
);

it("通用工作簿按可见范围计版，固定报告保留同店同名递增的序列",
  /** 隔离其他私有会话的文件。显式共享后，即使原会话被删除也能参与计版。 */
  async (): Promise<void> => {
    const a = startField(shop, {});
    expect((await deliver(a)).version).toBe(1);
    const item = await deliver(a, 14);
    finishField(a);
    expect(item.version).toBe(2);
    const b = startField(shop, {});
    expect(await report(b)).toBe(1);
    finishField(b);
    const c = startField(shop, {});
    expect((await deliver(c)).version).toBe(1);
    finishField(c);
    shareWorkspaceItem(owner, shop, { sessionId: a.sessionId }, item.id);
    await deleteHistory(owner, shop, a.sessionId);
    const d = startField(shop, {});
    expect(await report(d)).toBe(3);
    finishField(d);
    const e = startField(shop, {});
    expect(await report(e)).toBe(4);
    finishField(e);
    const f = startField(shop, {});
    expect((await deliver(f)).version).toBe(3);
    finishField(f);
  }, 15000,
);
