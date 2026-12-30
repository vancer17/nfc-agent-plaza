// @vitest-environment node
/** 真实工作区版本与业务运行下的评价归一化、统计、原文引用、筛选和权限。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import ExcelJS from "exceljs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/merchant/shops/[id]/diagnosis/chat/reviews/route";
import type { ReviewEvidence, ReviewPage, ReviewRecord } from "@/domain/b1/reviews";
import { withShopDb } from "@/server/shops/store";
import { fieldOwner, fieldShop, fieldUpload, finishField, lastEvidence, startField } from "@/test/run-field";
import { deleteHistory, historyDetail } from "./history";
import { runTool } from "./run-tools";
import * as workspace from "./workspace-store";

vi.mock("@/server/merchant-context",
  /** 只替换登录身份，门店和文件仍由真实授权链路验证。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);
let shop: string, close: () => void;
beforeEach(
  /** 每次使用独立的工作区与门店。 */
  (): void => { ({ shop, close } = fieldShop()); },
);
afterEach(
  /** 回收测试库及全部原件。 */
  (): void => close(),
);

/** 按商家导出的格式构造含 UTF-8 文件标记的评价原件。 */
function csv(lines: string[]): File {
  return new File(["\uFEFF" + lines.join("\r\n")], "样例评价.csv", { type: "text/csv" });
}

/** 从真实下载入口按经营者身份打开当前会话的原文。 */
function get(path: string, query: Record<string, string> = {}): Promise<Response> {
  const url = new URL(path, "https://store.test");
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  return GET(new Request(url), { params: Promise.resolve({ id: shop }) });
}

/** 使用工具实际记录的引用分页核对，不自行构造评价编号。 */
async function page(url: string, query?: Record<string, string>): Promise<ReviewPage> {
  const response = await get(url, query);
  expect(response.status).toBe(200);
  return response.json();
}

/** 从私有原件启动一次真实单店评价调查，所有返回路径都完成本次运行。 */
async function investigate(file: File, sheet?: string): Promise<{ evidence: ReviewEvidence; receipt: string; session: string }> {
  const { job, id } = await fieldUpload(shop, file, "store");
  try {
    const receipt = await runTool(job.access, randomUUID(), { kind: "reviews", name: "评价样本", input: { id, sheet } },
      AbortSignal.timeout(10000));
    const evidence = lastEvidence(job);
    if (evidence.kind !== "reviews") throw new Error("缺少评价引用。");
    return { evidence, receipt, session: job.sessionId };
  } finally { finishField(job); }
}

it("分离平台和店内样本，保留冲突叙述，过滤其他店和草稿，去重后可复核引用和逐字原文",
  /** 对照完整导出文件核验程序计数、时间、来源、遗漏原因和检索。 */
  async (): Promise<void> => {
    const { evidence, receipt } = await investigate(csv([
      "来源,门店名称,评价ID,评价日期,评分,评价内容,状态,手机号",
      "抖音,样例餐厅一店,0000180000000000002,2026/12/01,4.5,入口难找但停车方便,已发表,13000000000",
      "抖音,样例餐厅一店,0000180000000000002,2026-12-01,,入口难找但停车方便,已发表,",
      "大众点评,样例餐厅一店,0000180000000000002,2026-12-01T18:05:00Z,2,停车不方便但入口很明显,已发表,",
      "店内回访,样例餐厅一店,,日期未知,,停车并不难,已发表,",
      "店内回访,样例餐厅一店,,日期未知,,停车并不难,已发表,",
      "抖音,样例餐厅一店,01800000000000002,2026-12-03,3,,已发表,",
      "抖音,样例餐厅二店,321,2026-12-03,1,仅属二店,已发表,",
      "抖音,,322,2026-12-03,1,没有门店标记,已发表,",
      "抖音,样例餐厅一店,323,2026-12-03,1,尚未发布,草稿,",
      "抖音,样例餐厅一店,324,2026-12-03,9,,已发表,",
    ]));
    expect(evidence).toMatchObject({kind:"reviews",total:5,written:4,dated:3,start:"2026-12-01",end:"2026-12-03",
      duplicates:1,otherStore:2,omitted:1,draft:1,anonymousRows:2,namedStore:true});
    expect(receipt).not.toMatch(/手机号|13000000000|仅属二店|尚未发布|没有门店标记|0000180000000000002/);
    expect(receipt).not.toContain("/api/merchant");
    expect(JSON.parse(receipt)).toMatchObject({
      coverage: { timeZone: "Asia/Shanghai", timeZoneSource: "门店未配置时区，使用默认值" },
    });
    const all=await page(evidence.url);
    expect(new Set(all.rows.map(
      /** 每条记录都能独立回查。 */
      (row: ReviewRecord): string => row.ref,
    )).size).toBe(5);
    expect(all.rows[0]).toMatchObject({channel:"平台评价",text:"入口难找但停车方便",stars:4.5});
    expect(all.rows[1]).toMatchObject({date:"2026-12-02",hasPlatformId:true});
    expect(all.rows[2]).toMatchObject({source:"店内回访",channel:"店内反馈",date:null,hasPlatformId:false});
    expect(all.rows[0].ref).not.toBe(all.rows[1].ref);
    expect(all.rows[4]).toMatchObject({text:"",stars:3});
    expect((await page(evidence.url,{q:all.rows[0].ref.toUpperCase()})).rows).toEqual([all.rows[0]]);
    expect((await page(evidence.url,{q:"停车并不难",source:"店内回访"})).total).toBe(2);
    expect((await page(evidence.url,{q:"%"})).total).toBe(0);
    expect((await page(evidence.url,{from:"2026-12-02",to:"2026-12-03"})).total).toBe(2);
    expect((await get(evidence.url,{to:"2026-02-30"})).status).toBe(422);
  },
);

it("仅引用该版本的本店会话能查阅，私有原件删除后同步清理评价与引用",
  /** 经过实际业务删除事务，外部身份和同店其他会话均无法借用原文链接。 */
  async (): Promise<void> => {
    const { evidence, session } = await investigate(csv(["内容,星级", "等位太久,2"]));
    const other = startField(shop, {});
    expect((await get(evidence.url)).status).toBe(200);
    expect((await get(evidence.url, { sessionId: other.sessionId })).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
    expect((await get(evidence.url)).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", fieldOwner);
    expect((await get(evidence.url)).headers.get("cache-control")).toBe("private, no-store");
    await deleteHistory(fieldOwner, shop, session);
    withShopDb(
      /** 原件和规范化结果必须一起回收，不能留下可被其他会话取得的残行。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT count(*) n FROM b1_review_versions").get()?.n).toBe(0);
        expect(db.prepare("SELECT count(*) n FROM b1_review_samples").get()?.n).toBe(0);
      },
    );
    expect((await get(evidence.url)).status).toBe(404);
  },
);

it("多页工作簿按实际页签处理，逐条 Excel 星级可独立导入，前导零不丢失",
  /** 第一张表只有汇总值，禁止把它当作评价明细或默选工作表。 */
  async (): Promise<void> => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("合计").addRows([["评分", "评价人数"], [4.9, 1200]]);
    workbook.addWorksheet("评价").addRows([["平台", "评价ID", "评分"], ["美团", "00009", 4], ["美团", "9", 5]]);
    const file = new File([new Uint8Array(await workbook.xlsx.writeBuffer())], "星级.xlsx");
    await expect(investigate(file)).rejects.toThrow("指定评价所在的页签");
    await expect(investigate(file, "合计")).rejects.toThrow("汇总指标");
    const { evidence } = await investigate(file, "评价");
    expect(evidence).toMatchObject({ total: 2, written: 0, dated: 0, anonymousRows: 0, namedStore: false });
    expect((await page(evidence.url)).rows).toMatchObject([{ stars: 4 }, { stars: 5 }]);
  },
);

it("汇总星级、编号冲突和多店混合不能充当本店样本",
  /** 验证错误不是零条有效记录，也不会发布假结果。 */
  async (): Promise<void> => {
    await expect(investigate(csv(["综合评分,评价人数", "4.9,1200"]))).rejects.toThrow("逐条评价");
    await expect(investigate(csv(["评价ID,评价内容,来源", "1,首次,美团", "1,改写,美团"]))).rejects.toThrow("资料冲突");
    await expect(investigate(csv(["门店编号,评价内容,来源", "A1,内容一,美团", "A2,内容二,美团"]))).rejects.toThrow("多个平台门店");
    await expect(investigate(csv(["门店名称,评价内容", "仅属二店,内容"]))).rejects.toThrow("没有可归属");
  },
);

it("分页维持导入顺序，按文件版本和资料范围复用规范结果，切换仅附件时不读取本店筛选",
  /** 对同一份共享文件先按店查，再仅按附件查。核对跨轮筛选、分页计数及门店资料不泄露。 */
  async (): Promise<void> => {
    const lines = ["门店名称,评价内容,评分"];
    for (let i = 0; i < 15; i++) lines.push("样例餐厅一店,意见编号" + (100 + i) + ",4");
    lines.push("二店,来自文件的其他记录,5");
    const item = await workspace.saveWorkspaceUpload(fieldOwner, shop, {}, csv(lines), "shop", randomUUID());
    const single = startField(shop, { evidenceScope: "store", workspaceFileIds: [item.id] });
    using reads = vi.spyOn(workspace, "workspaceBytesIn");
    const tool = { kind: "reviews" as const, name: "评价样本", input: { id: item.id } };
    const signal = AbortSignal.timeout(15000);
    await runTool(single.access, randomUUID(), tool, signal);
    const first = lastEvidence(single);
    if (first.kind !== "reviews") throw new Error("缺少评价依据。");
    const a = await page(first.url), b = await page(first.url, { page: "2" });
    expect(a.total).toBe(15);
    expect(a.rows).toHaveLength(12);
    expect(b.rows).toMatchObject([{ text: "意见编号112" }, { text: "意见编号113" }, { text: "意见编号114" }]);
    expect((await page(first.url, { q: "113" })).rows[0].ref).toBe(b.rows[1].ref);
    const filtered = await runTool(single.access, randomUUID(), { ...tool, input: { id: item.id, q: "113" } }, signal);
    expect(JSON.parse(filtered)).toMatchObject({ data: { matches: { total: 1, written: 1, rows: [{ ref: b.rows[1].ref }] } } });
    expect(lastEvidence(single)).toMatchObject({ datasetId: first.datasetId });
    expect(reads).toHaveBeenCalledTimes(1);
    finishField(single);
    expect(historyDetail(fieldOwner, shop, single.sessionId).turns[0].fieldEvidence).toHaveLength(1);
    const restricted = startField(shop, { evidenceScope: "selectedFiles", workspaceFileIds: [item.id] });
    const receipt = await runTool(restricted.access, randomUUID(), tool, signal);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(receipt).not.toContain("样例餐厅一店");
    expect(receipt).toContain("未按本店名称筛选");
    expect(JSON.parse(receipt)).toMatchObject({ data: { counts: { total: 16 } } });
    const second = lastEvidence(restricted);
    if (second.kind !== "reviews") throw new Error("缺少评价依据。");
    expect(second.datasetId).not.toBe(first.datasetId);
    expect((await get(first.url, { sessionId: restricted.sessionId })).status).toBe(404);
  },
);
