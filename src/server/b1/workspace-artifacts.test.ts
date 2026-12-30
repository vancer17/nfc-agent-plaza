// @vitest-environment node
/** B1 资料版本与共享报告。用独立门店库、业务受理和真实 HTTP 路由核对退役前后的授权范围。 */
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import sharp from "sharp";
import ExcelJS from "exceljs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, PATCH, POST } from "@/app/api/merchant/shops/[id]/diagnosis/workspace/route";
import { GET as reportRoute } from "@/app/api/merchant/shops/[id]/diagnosis/chat/report/route";
import { workspaceMimes, type WorkspaceItem } from "@/domain/b1/workspace";
import { createShop, withShopDb } from "@/server/shops/store";
import { fieldOwner as owner, fieldShop, finishField, startField } from "@/test/run-field";
import { transaction } from "./history-store";
import { deleteHistory } from "./history";
import { purgeWorkspaceSession } from "./workspace-purge";
import { runAnalysis } from "./run-analysis";
import { insertWorkspaceItem, listWorkspace, runFiles, saveWorkspaceUpload, searchWorkspaceForAgent, workspaceSchema } from "./workspace-store";

vi.mock("@/server/merchant-context",
  /** 只替换登录解析，资料和版本授权仍由实际门店库核对。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);

const base = "https://example.test";
let shop: string, close: () => void;
beforeEach(
  /** 每个用例创建一间独立的样例门店。 */
  (): void => { ({ shop, close } = fieldShop()); },
);
afterEach(
  /** 测试结束后销毁临时门店数据。 */
  (): void => close(),
);

/** 模拟门店详情路径，跨店用例保持相同账号切换目标门店。 */
function context(id: string = shop): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

/** 同源提交显式保存操作，验证授权不能通过来源链接升级为共享权限。 */
function share(payload: object): Promise<Response> {
  return PATCH(new Request(base, { method: "PATCH", headers: { Origin: base },
    body: JSON.stringify({ action: "share", ...payload }) }), context());
}

/** 通过资料上传路由暂存一个小文件，测试重试时复用相同业务操作号。 */
function stage(
  draftId: string, title: string, sessionId?: string, requestId: string = randomUUID(), retain: boolean = false,
): Promise<Response> {
  const form = new FormData();
  form.set("file", new File(["相同内容"], title));
  form.set("draftId", draftId);
  if (sessionId) form.set("sessionId", sessionId);
  if (retain) form.set("retain", "1");
  form.set("requestId", requestId);
  return POST(new Request(base, { method: "POST", headers: { Origin: base }, body: form }), context());
}

it("首问只将选中附件和明确保留的版本加入会话，跳过的私有暂存件不会进入后续本店检索",
  /** 上传顺序与选入顺序相反，另含主动保存至本店、保留在会话及从消息中移除的版本。 */
  async (): Promise<void> => {
    const draftId = randomUUID(), requestId = randomUUID();
    const { item: first }: { item: WorkspaceItem } = await (await stage(draftId, "第一份.txt")).json();
    const { item: next }: { item: WorkspaceItem } = await (await stage(draftId, "第二份.txt", undefined, requestId)).json();
    expect((await stage(draftId, "第二份.txt", undefined, requestId, true)).status).toBe(409);
    const { item: removed }: { item: WorkspaceItem } = await (await stage(draftId, "已移除.txt")).json();
    const { item: shared }: { item: WorkspaceItem } = await (await stage(draftId, "共享.txt")).json();
    expect((await share({ id: shared.id, draftId })).status).toBe(200);
    expect((await stage(draftId, "浏览保存.txt", undefined, randomUUID(), true)).status).toBe(201);
    const job = startField(shop, { draftId, workspaceFileIds: [next.id, first.id] });
    expect(JSON.parse(job.prompt).选中文件).toMatchObject([{ id: next.id }, { id: first.id }]);
    withShopDb(
      /** 物理记录次序发生变化时，资料目录仍沿用已受理的顺序。 */
      (db: DatabaseSync): void => {
        const turn = db.prepare("SELECT turn_id FROM b1_runs WHERE id=?").get(job.runId);
        db.prepare("UPDATE b1_workspace_inputs SET rowid=-rowid WHERE sessionId=?").run(job.sessionId);
        expect(runFiles(db, owner, shop, job.sessionId, String(turn?.turn_id))).toMatchObject([{ id: next.id }, { id: first.id }]);
      },
    );
    finishField(job);
    const { sessionId } = job;
    expect(searchWorkspaceForAgent(owner, shop, sessionId, "已移除")).toEqual([]);
    expect(searchWorkspaceForAgent(owner, shop, sessionId, "浏览保存")).toMatchObject([{ scope: "session" }]);
    expect((await GET(new Request(base + removed.url), context())).status).toBe(404);
    expect((await stage(draftId, "迟到的上传.txt")).status).toBe(409);
    expect((await (await stage(draftId, "第二份.txt", undefined, requestId)).json()).item.id).toBe(next.id);
    await deleteHistory(owner, shop, sessionId);
    expect(await (await GET(new Request(base + shared.downloadUrl), context())).text()).toBe("相同内容");
  },
);

it("已有会话的上传在受理前只对当前草稿可见，错误提交不回收任何文件",
  /** 用同店另一会话和失效的选中编号尝试认领，核对失败回滚及成功清理。 */
  async (): Promise<void> => {
    const initial = startField(shop, {});
    finishField(initial);
    const { sessionId } = initial;
    const other = startField(shop, {});
    finishField(other);
    const draftId = randomUUID();
    const { item }: { item: WorkspaceItem } = await (await stage(draftId, "暂存.txt", sessionId)).json();
    const { item: selected }: { item: WorkspaceItem } = await (await stage(draftId, "选中的上传.txt", sessionId)).json();
    const another = randomUUID();
    const { item: untouched }: { item: WorkspaceItem } = await (await stage(another, "未提交.txt", sessionId)).json();
    expect((await GET(new Request(base + item.url), context())).status).toBe(200);
    expect((await stage(draftId, "跨会话.txt", other.sessionId)).status).toBe(409);
    expect((await stage(draftId, "无会话.txt")).status).toBe(409);
    expect((await stage(draftId, "保留.txt", sessionId, randomUUID(), true)).status).toBe(422);
    expect(listWorkspace(owner, shop, { sessionId, draftId }, "session")).toHaveLength(2);
    expect(listWorkspace(owner, shop, { sessionId }, "session")).toEqual([]);
    expect(searchWorkspaceForAgent(owner, shop, sessionId, "")).toEqual([]);
    /** 未经授权的会话不能认领或清理另一会话的暂存内容。 */
    const cross = (): void => { startField(shop, { sessionId: other.sessionId, draftId }); };
    expect(cross).toThrow(expect.objectContaining({ status: 409 }));
    /** 在草稿绑定之后才发现文件版本无效时，受理事务必须回滚。 */
    const invalid = (): void => { startField(shop, { sessionId, draftId, workspaceFileIds: [randomUUID()] }); };
    expect(invalid).toThrow(expect.objectContaining({ status: 404 }));
    expect((await GET(new Request(base + item.url), context())).status).toBe(200);
    const admitted = startField(shop, { sessionId, draftId, workspaceFileIds: [selected.id] });
    finishField(admitted);
    expect((await GET(new Request(base + item.url), context())).status).toBe(404);
    expect((await GET(new Request(base + untouched.url), context())).status).toBe(200);
    expect(searchWorkspaceForAgent(owner, shop, sessionId, "")).toMatchObject([{ id: selected.id }]);
    const emptied = startField(shop, { sessionId, draftId: another });
    finishField(emptied);
    expect((await GET(new Request(base + untouched.url), context())).status).toBe(404);
    expect(searchWorkspaceForAgent(owner, shop, sessionId, "")).toMatchObject([{ id: selected.id }]);
    const { item: abandoned }: { item: WorkspaceItem } = await (await stage(randomUUID(), "未发送.txt", sessionId)).json();
    await deleteHistory(owner, shop, sessionId);
    expect((await GET(new Request(base + abandoned.url), context())).status).toBe(404);
    withShopDb(
      /** 最后一份引用消失后才回收原件。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT 1 FROM b1_workspace_blobs").get()).toBeUndefined();
      },
    );
  },
);

it("同一上传操作不能改为直接共享或移到其他草稿，受理后仍可按原参数重试",
  /** 分别在草稿、共享和认领三个时点重放真实上传，核对处理范围及重复请求的返回值。 */
  async (): Promise<void> => {
    const draftId = randomUUID(), requestId = randomUUID();
    const title = "订单.txt", file = new File(["相同内容"], title);
    const { item }: { item: WorkspaceItem } = await (await stage(draftId, title, undefined, requestId)).json();
    await expect(saveWorkspaceUpload(owner, shop, { draftId }, file, "shop", requestId)).rejects.toMatchObject({ status: 409 });
    await expect(saveWorkspaceUpload(owner, shop, {}, file, "shop", requestId)).rejects.toMatchObject({ status: 409 });
    expect((await stage(randomUUID(), title, undefined, requestId)).status).toBe(409);
    expect(listWorkspace(owner, shop, {}, "shop")).toEqual([]);
    expect((await share({ id: item.id, draftId })).status).toBe(200);
    expect((await (await stage(draftId, title, undefined, requestId)).json()).item).toMatchObject({ id: item.id, scope: "shop" });
    const first = startField(shop, { draftId });
    finishField(first);
    expect((await stage(draftId, title, undefined, requestId, true)).status).toBe(409);
    expect((await stage(draftId, title, first.sessionId, requestId)).status).toBe(409);
    expect((await (await stage(draftId, title, undefined, requestId)).json()).item.id).toBe(item.id);
  },
);

it("已有会话的草稿只允许原目标和原账号使用，受理后不得重复认领或追加上传",
  /** 通过共享移走首个暂存文件后仍须保持草稿归属，重试不能借旧草稿把新文件加进本店。 */
  async (): Promise<void> => {
    const initial = startField(shop, {});
    finishField(initial);
    const other = startField(shop, {});
    finishField(other);
    const { sessionId } = initial;
    const draftId = randomUUID(), requestId = randomUUID(), title = "店内记录.txt";
    const { item }: { item: WorkspaceItem } = await (await stage(draftId, title, sessionId, requestId)).json();
    const wrongSession = new URL(item.url, base);
    wrongSession.searchParams.set("sessionId", other.sessionId);
    expect((await GET(new Request(wrongSession), context())).status).toBe(404);
    expect((await share({ id: item.id, draftId, sessionId: other.sessionId })).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", "其他账号");
    expect((await GET(new Request(base + item.url), context())).status).toBe(404);
    expect((await share({ id: item.id, draftId, sessionId })).status).toBe(404);
    expect((await stage(draftId, "他人.txt", sessionId)).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
    expect((await share({ id: item.id, draftId, sessionId })).status).toBe(200);
    expect((await stage(draftId, "错误的目标.txt", other.sessionId)).status).toBe(409);
    const selected = await stage(draftId, "本轮资料.txt", sessionId);
    const { item: accepted }: { item: WorkspaceItem } = await selected.json();
    const run = startField(shop, { sessionId, draftId, workspaceFileIds: [accepted.id] });
    finishField(run);
    expect((await stage(draftId, "迟到的上传.txt", sessionId)).status).toBe(409);
    expect((await stage(draftId, title, undefined, requestId)).status).toBe(409);
    expect((await (await stage(draftId, title, sessionId, requestId)).json()).item.id).toBe(item.id);
    /** 幂等重试由原受理编号命中，另一笔新提交不能消费已关闭的草稿。 */
    const reuse = (): void => { startField(shop, { sessionId, draftId }); };
    expect(reuse).toThrow(expect.objectContaining({ status: 409 }));
    expect(searchWorkspaceForAgent(owner, shop, sessionId, "迟到")).toEqual([]);
    await deleteHistory(owner, shop, sessionId);
    expect((await stage(draftId, "会话已删除.txt", sessionId)).status).toBe(404);
    expect(listWorkspace(owner, shop, {}, "shop")).toMatchObject([{ id: item.id }]);
    expect(await (await GET(new Request(base + item.downloadUrl), context())).text()).toBe("相同内容");
  },
);

it("上传可重试，多页工作簿可预览。草稿认领后只允许当前会话或显式保存的版本访问",
  /** 验证原件字节、跨门店隔离、目录过滤、共享和删除会话的连续行为。 */
  async (): Promise<void> => {
    const book = new ExcelJS.Workbook();
    book.addWorksheet("预约").addRow(["本月"]);
    book.addWorksheet("退款").addRow(["第二张的准确值", 130]);
    const raw = new Uint8Array(await book.xlsx.writeBuffer());
    const draftId = randomUUID(), form = new FormData();
    form.append("file", new File([raw], "商户原件.xlsx"));
    form.append("draftId", draftId);
    form.append("requestId", randomUUID());
    /** 上传同一个草稿中的同一份文件。 */
    const upload = (): Promise<Response> => POST(new Request(base, { method: "POST", headers: { Origin: base }, body: form }), context());
    const response = await upload();
    expect(response.status).toBe(201);
    const { item } = await response.json();
    expect((await (await upload()).json()).item.id).toBe(item.id);
    expect(await (await GET(new Request(base + item.url), context())).text()).toContain("第二张的准确值");
    const downloaded = await GET(new Request(base + item.downloadUrl), context());
    expect(Buffer.from(await downloaded.arrayBuffer()).equals(raw)).toBe(true);
    const other = createShop(owner, { name: "第二家店", category: "hotel" }).merchant.id;
    expect((await GET(new Request(base + item.url), context(other))).status).toBe(404);
    expect((await share({ id: item.id, draftId: randomUUID() })).status).toBe(404);
    const job = startField(shop, { draftId, workspaceFileIds: [item.id] });
    finishField(job);
    expect((await GET(new Request(base + item.url), context())).status).toBe(404);
    const { sessionId } = job;
    const input = new URLSearchParams({ sessionId, view: "input-files", ids: item.id + "," + randomUUID() });
    expect(await (await GET(new Request(base + "?" + input), context())).json()).toMatchObject({ items: [{ id: item.id }] });
    expect((await share({ id: item.id, sessionId })).status).toBe(200);
    await deleteHistory(owner, shop, sessionId);
    expect(listWorkspace(owner, shop, {}, "shop")).toMatchObject([{ id: item.id, scope: "shop" }]);
  },
);

/** 构造旧版真实表结构中的共享报告，只登记明确关联的原件。返回值均为不可变资料编号。 */
function archive(sessionId: string, turnId: string, workbook?: Buffer): { report: string; data: string; unlinked: string } {
  return withShopDb(
    /** 保存同名干扰文件、应回收的私有明细，以及需要一直可核验的共享来源。 */
    (db: DatabaseSync): { report: string; data: string; unlinked: string } => {
      workspaceSchema(db);
      const record = { sessionId, turnId, title: "周报.html", sourcePath: "存量/正文", mime: "text/html" };
      const report = insertWorkspaceItem(db, owner, shop, { ...record, origin: randomUUID(), kind: "result", scope: "shop",
        bytes: Buffer.from("<h1>已保存的历史报告</h1>") });
      insertWorkspaceItem(db, owner, shop, { ...record, origin: randomUUID(), kind: "result", scope: "session",
        sourcePath: "其他/周报.html", bytes: Buffer.from("<h1>未保存内容</h1>") });
      const data = insertWorkspaceItem(db, owner, shop, { sessionId, turnId, origin: randomUUID(), scope: "session",
        sourcePath: "历史明细", kind: workbook ? "result" : "process", title: workbook ? "核对.xlsx" : "核对.csv",
        mime: workbook ? workspaceMimes[".xlsx"] : "text/csv", bytes: workbook ?? Buffer.from("订单编号,金额\n001,38") });
      db.prepare("INSERT INTO b1_workspace_sources(item,source) VALUES(?,?)").run(report, data);
      const unlinked = insertWorkspaceItem(db, owner, shop, { sessionId, turnId, origin: randomUUID(), kind: "process",
        scope: "session", sourcePath: "同名/核对.csv", title: "核对.csv", mime: "text/csv", bytes: Buffer.from("订单编号,金额\n002,99") });
      return { report, data, unlinked };
    },
  );
}

/** 直接访问登记过的会话与轮次，故意带入未获授权的同名引用，确保无法影响交付。 */
function reportFile(sessionId: string, turnId: string, format: string, target: string = shop): Promise<Response> {
  const query = new URLSearchParams({ sessionId, turnId, format, ref: "同名/核对.csv" });
  return reportRoute(new Request(base + "?" + query), context(target));
}

/** 退役命令和正常业务删除共用事务内的资料清理规则。 */
function retire(sessionId: string): void {
  withShopDb(
    /** 按当前账户和门店操作，不依赖任何已退役会话表。 */
    (db: DatabaseSync): void => transaction(db,
      /** 退役重试不得影响已保存的资料版本。 */
      (): void => purgeWorkspaceSession(db, owner, shop, sessionId),
    ),
  );
}

it("历史报告只读取已保存的共享原件和其直接来源，退役前后都不能按旧会话或同名路径获取其他资料",
  /** 用实际历史导出验证只包含已关联的 CSV，禁止间接共享、跨店、跨轮和外部回源。 */
  async (): Promise<void> => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const sessionId = randomUUID(), turnId = "first";
    const { report, data, unlinked } = archive(sessionId, turnId);
    const foreign = createShop(owner, { name: "其他店铺", category: "hotel" }).merchant.id;
    const privateFile = new Request(base + "?sessionId=" + sessionId + "&id=" + data);
    expect((await GET(privateFile, context())).status).toBe(404);
    expect((await share({ id: data, sessionId })).status).toBe(404);
    retire(sessionId);
    retire(sessionId);
    const [item] = listWorkspace(owner, shop, {}, "shop");
    expect(item).toMatchObject({ id: report, sourceIds: [data] });
    expect(item).not.toHaveProperty("sourcePath");
    expect((await GET(privateFile, context())).status).toBe(404);
    const source = await GET(new Request(base + "?id=" + data + "&via=" + report + "&format=download"), context());
    expect(await source.text()).toBe("订单编号,金额\n001,38");
    expect((await share({ id: data, via: report })).status).toBe(422);
    expect((await GET(new Request(base + "?id=" + unlinked + "&via=" + report), context())).status).toBe(404);
    expect((await GET(new Request(base + "?id=" + data + "&via=" + randomUUID()), context())).status).toBe(404);
    expect((await GET(new Request(base + "?view=turn-media&turnId=first"), context())).status).toBe(400);
    expect((await reportFile(sessionId, turnId, "html", foreign)).status).toBe(404);
    expect((await reportFile(sessionId, "different", "html")).status).toBe(404);
    const meta = await (await reportFile(sessionId, turnId, "meta")).json();
    expect(meta.report).toMatchObject({ title: "周报", html: true, excel: true, artifactId: report });
    const html = await reportFile(sessionId, turnId, "html");
    expect(html.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
    expect(await html.text()).toContain("已保存的历史报告");
    const xlsx = await reportFile(sessionId, turnId, "xlsx");
    const opened = new ExcelJS.Workbook();
    await opened.xlsx.load(await xlsx.arrayBuffer());
    expect(opened.worksheets).toHaveLength(1);
    expect(opened.worksheets[0].getCell("A2").value).toBe("001");
    expect(opened.worksheets[0].getCell("B2").value).toBe(38);
    expect(fetcher).not.toHaveBeenCalled();
  },
);

it("共享历史报告显式关联的工作簿逐字保留，清理其他资料不能删除仍被引用的相同内容",
  /** 不用近似生成的工作簿顶替存量原件，下载后直接与归档字节对比。 */
  async (): Promise<void> => {
    const book = new ExcelJS.Workbook();
    book.addWorksheet("退款").addRow(["核对值", 130]);
    const bytes = Buffer.from(await book.xlsx.writeBuffer());
    const sessionId = randomUUID(), turnId = "result";
    archive(sessionId, turnId, bytes);
    withShopDb(
      /** 同一批原始字节还属于一份待删除的普通附件。 */
      (db: DatabaseSync): void => {
        insertWorkspaceItem(db, owner, shop, { sessionId, origin: randomUUID(), title: "核对.xlsx", bytes,
          kind: "upload", scope: "session", mime: workspaceMimes[".xlsx"] });
      },
    );
    retire(sessionId);
    const xlsx = await reportFile(sessionId, turnId, "xlsx");
    expect(Buffer.from(await xlsx.arrayBuffer()).equals(bytes)).toBe(true);
    withShopDb(
      /** 应只剩两份被引用的原件，且不再创建历史归档任务表。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT COUNT(*) n FROM b1_workspace_items").get()?.n).toBe(2);
        expect(db.prepare("SELECT COUNT(*) n FROM b1_workspace_blobs").get()?.n).toBe(2);
        expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='b1_workspace_captures'").get()).toBeUndefined();
      },
    );
  },
);

it("旧库没有全部资料表时只清理指定会话留下的草稿关联",
  /** 最小 SQLite 旧库不应因缺少内容表而跳过独立关系清理。 */
  (): void => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE b1_workspace_drafts(owner TEXT,shop TEXT,sessionId TEXT)");
      const add = db.prepare("INSERT INTO b1_workspace_drafts VALUES(?,?,?)");
      add.run(owner, shop, "first");
      add.run(owner, shop, "other");
      purgeWorkspaceSession(db, owner, shop, "first");
      expect(db.prepare("SELECT sessionId FROM b1_workspace_drafts").all()).toEqual([{ sessionId: "other" }]);
    } finally { db.close(); }
  },
);

it.each(["浏览", "上传"])("新店没有任何会话表时可直接%s资料并在首问中检索",
  /** 独立门店库不预先建表，检查首次请求的初始化顺序和作用域。 */
  async (operation: string): Promise<void> => {
    withShopDb(
      /** 新门店尚未发起经营诊断。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('b1_runs','b1_analysis_sources')").all()).toEqual([]);
      },
    );
    const draftId = randomUUID();
    if (operation === "浏览") expect(listWorkspace(owner, shop, { draftId }, "all", "清单")).toEqual([]);
    const response = await stage(draftId, "清单.txt");
    expect(response.status).toBe(201);
    const { item }: { item: WorkspaceItem } = await response.json();
    expect(listWorkspace(owner, shop, { draftId }, "session", "清单")).toMatchObject([{ id: item.id }]);
    const job = startField(shop, { draftId, workspaceFileIds: [item.id] });
    expect(searchWorkspaceForAgent(owner, shop, job.sessionId, "清单")).toMatchObject([{ id: item.id }]);
    finishField(job);
  },
);

/** 通过真实计算登记和导出生成同一轮的 PNG、XLSX，完成前任何一份都不能保存到本店。 */
async function generatedFiles(fileIds: string[], draftId?: string): Promise<{ sessionId: string; chart: string; workbook: string }> {
  const job = startField(shop, { workspaceFileIds: fileIds, draftId });
  const command = { callId: randomUUID(), digest: "e".repeat(64), fileIds, bytes: 150 };
  await runAnalysis(job.access, { ...command, action: { op: "start" } });
  await runAnalysis(job.access, { ...command, action: { op: "finish", result: { ok: true, output: "已装载" } } });
  /** 每个最终文件使用独立授权和收据。 */
  async function deliver(title: string, raw: Buffer): Promise<string> {
    const call = { ...command, callId: randomUUID(), fileIds: [] };
    await runAnalysis(job.access, { ...call, action: { op: "start" } });
    const response = await runAnalysis(job.access, { ...call, action: { op: "deliver", title } }, undefined, raw);
    return (await response.json()).data.artifacts[0].id;
  }
  const book = new ExcelJS.Workbook();
  book.addWorksheet("库存").addRows([["批次", "数量"], ["周一", 10], ["周二", 20]]);
  const chart = await deliver("库存.png", await sharp({ create: { width: 10, height: 20, channels: 3, background: "blue" } }).png().toBuffer());
  const workbook = await deliver("库存.xlsx", Buffer.from(await book.xlsx.writeBuffer()));
  expect((await share({ sessionId: job.sessionId, id: chart })).status).toBe(404);
  finishField(job);
  return { sessionId: job.sessionId, chart, workbook };
}

it("无文件依赖的成果保存到本店后删除原会话，只有显式保存的版本仍可下载",
  /** 对照会话删除前后的同一原件字节、资料列表及未保存的同轮工作簿。 */
  async (): Promise<void> => {
    const { sessionId, chart, workbook } = await generatedFiles([]);
    const response = await share({ sessionId, id: chart });
    expect(response.status).toBe(200);
    const { item } = await response.json();
    const before = await GET(new Request(base + item.downloadUrl), context());
    expect(before.status).toBe(200);
    await deleteHistory(owner, shop, sessionId);
    expect(listWorkspace(owner, shop, {}, "shop")).toMatchObject([{ id: chart, scope: "shop" }]);
    const after = await GET(new Request(base + item.downloadUrl), context());
    expect(after.status).toBe(200);
    expect(Buffer.from(await after.arrayBuffer()).equals(Buffer.from(await before.arrayBuffer()))).toBe(true);
    expect((await GET(new Request(base + "?id=" + workbook), context())).status).toBe(404);
  },
);

it("删除原会话只保留已发布成果所需的私有来源，来源撤销后原成果与后续派生件一起失效",
  /** 私有原件仍受控，不能借门店成果直接取得。新会话仅可复用已保存版本。 */
  async (): Promise<void> => {
    const draftId = randomUUID();
    const { item: input } = await (await stage(draftId, "进货.txt")).json();
    const first = await generatedFiles([input.id], draftId);
    expect((await share({ sessionId: first.sessionId, id: first.workbook })).status).toBe(200);
    await deleteHistory(owner, shop, first.sessionId);
    const [saved] = listWorkspace(owner, shop, {}, "shop");
    expect(saved).toMatchObject({ id: first.workbook, sourceIds: [] });
    expect((await GET(new Request(base + saved.downloadUrl), context())).status).toBe(200);
    expect((await GET(new Request(base + "?id=" + input.id + "&via=" + saved.id), context())).status).toBe(404);
    expect((await share({ id: input.id, sessionId: first.sessionId })).status).toBe(404);
    const next = await generatedFiles([saved.id]);
    expect(searchWorkspaceForAgent(owner, shop, next.sessionId, "进货")).toHaveLength(0);
    expect((await share({ sessionId: next.sessionId, id: next.chart })).status).toBe(200);
    await deleteHistory(owner, shop, next.sessionId);
    expect(listWorkspace(owner, shop, {}, "shop")).toHaveLength(2);
    withShopDb(
      /** 凭不可变编号撤销原件，依赖边不得因外键级联消失。 */
      (db: DatabaseSync): void => {
        const removed = db.prepare("DELETE FROM b1_workspace_items WHERE id=? AND scope='session' AND sessionId IS NULL").run(input.id);
        expect(removed.changes).toBe(1);
      },
    );
    expect(listWorkspace(owner, shop, {}, "shop")).toHaveLength(0);
    for (const id of [first.workbook, next.chart]) {
      expect((await GET(new Request(base + "?id=" + id + "&format=download"), context())).status).toBe(404);
    }
  },
);
