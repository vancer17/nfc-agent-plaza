// @vitest-environment node
/** B1 资料版本与共享报告。用独立门店库、业务受理和真实 HTTP 路由核对退役前后的授权范围。 */
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import ExcelJS from "exceljs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, PATCH, POST } from "@/app/api/merchant/shops/[id]/diagnosis/workspace/route";
import { GET as reportRoute } from "@/app/api/merchant/shops/[id]/diagnosis/chat/report/route";
import { workspaceMimes } from "@/domain/b1/workspace";
import { createShop, withShopDb } from "@/server/shops/store";
import { fieldOwner as owner, fieldShop, finishField, startField } from "@/test/run-field";
import { transaction } from "./history-store";
import { deleteHistory } from "./history";
import { purgeWorkspaceSession } from "./workspace-purge";
import { insertWorkspaceItem, listWorkspace, workspaceSchema } from "./workspace-store";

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
