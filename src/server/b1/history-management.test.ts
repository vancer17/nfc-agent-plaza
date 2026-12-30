// @vitest-environment node
/** 在临时门店库中通过实际历史路由验证业务会话、跨店范围、历史工作簿与删除后的资料边界。 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DELETE, GET, PATCH } from "@/app/api/merchant/shops/[id]/diagnosis/chat/history/route";
import { DELETE as removeGroup, GET as getGroup, PATCH as changeGroup } from "@/app/api/merchant/diagnosis/chat/history/route";
import type { HistoryDetail } from "@/domain/b1/history";
import { seedLegacyWaiting } from "./legacy-waiting.fixture";
import { fixtureProcessorId } from "@/test/b1-processor";
import { acceptChatRun } from "./chat-runs";
import { createShop, withShopDb } from "@/server/shops/store";
import { finish, readRun, writeChat } from "./chat-store";
import { chatContext, currentScope, groupPageScope } from "./group-scope";
import { deleteHistory, historyDetail } from "./history";
import { getWorkspaceItem, saveWorkspaceUpload, shareWorkspaceItem } from "./workspace-store";

vi.mock("@/server/merchant-context",
  /** 从测试环境取得当前经营者，保留真实门店归属查询。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);

const owner = "history-owner";
const asOf = "2026-06-01T04:00:00.000Z";
const origin = "https://example.test";
let directory: string, shop: string;

beforeEach(
  /** 每例单独建库，默认关闭模型与执行进程。 */
  (): void => {
    directory = mkdtempSync(join(tmpdir(), "b1-session-management-"));
    vi.stubEnv("SHOP_DATA_DIR", directory);
    vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
    for (const name of ["ALIBABA_API_KEY", "B1_WORKER_TOKEN"]) vi.stubEnv(name, "");
    shop = createShop(owner, { name: "历史管理测试", category: "restaurant" }).merchant.id;
    vi.stubGlobal("fetch", vi.fn());
  },
);

afterEach(
  /** 还原测试环境并回收门店及资料数据库。 */
  (): void => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  },
);

/** 对单店路径发起历史请求，跨店误用时可以指定其他门店。 */
function request(method: "GET" | "PATCH" | "DELETE", query: string = "", body?: object, target: string = shop): Promise<Response> {
  const url = origin + "/api/merchant/shops/" + target + "/diagnosis/chat/history" + query;
  const req = new Request(url, { method, headers: { Origin: origin }, body: body && JSON.stringify(body) });
  return ({ GET, PATCH, DELETE })[method](req, { params: Promise.resolve({ id: target }) });
}

/** 以真实受理和终态事务保存两轮业务会话，模拟问答、追问或仍待领取的第二次提交。 */
function sessionFixture(options: { group?: string[]; waiting?: boolean; active?: boolean } = {}): { id: string; scope: string } {
  const shops: { id: string }[] = [];
  for (const id of options.group ?? []) shops.push({ id });
  const request = new Request(origin + "/runs?scopeKey=" + groupPageScope(owner, shops).clientKey);
  const context = chatContext(request, options.group ? undefined : shop);
  vi.stubEnv("B1_WORKER_TOKEN", randomBytes(32).toString("hex"));
  const first = acceptChatRun({ processorId: fixtureProcessorId(), message: "订单下降了吗？", asOf }, context, randomUUID());
  const question = seedLegacyWaiting(first.runId, { title: "请补充", questions: [
    { question: "哪个时段？", choices: ["午市"], multiSelect: false },
  ] });
  writeChat(
    /** 首轮包含旧版追问，原生内部标识不得随可见历史返回。 */
    (db: DatabaseSync): void => {
      db.prepare("UPDATE b1_runs SET thread='内部线程' WHERE id=?").run(first.runId);
    },
  );
  const next = acceptChatRun({
    processorId: fixtureProcessorId(), sessionId: first.sessionId, message: "看午市", clarificationId: question.id,
    responses: [{ questionId: question.questionIds[0], choiceIds: question.choiceIds[0], text: "" }],
  }, context, randomUUID());
  if (options.waiting) {
    seedLegacyWaiting(next.runId, { title: "确认口径", questions: [
      { question: "按哪种口径？", choices: ["堂食"], multiSelect: false },
    ] });
  } else if (!options.active) writeChat(
    /** 已完成的第二轮使用正常的终态事务。 */
    (db: DatabaseSync): void => {
      finish(db, readRun(db, next.runId), { status: "done", text: "午市少了 3 单。" });
    },
  );
  vi.stubEnv("B1_WORKER_TOKEN", "");
  return { id: first.sessionId, scope: context.scope };
}

/** 用旧版交付格式写入一份历史工作簿，模拟升级前已保存的单店结果。 */
function seedLegacyWorkbook(): string {
  const id = randomUUID();
  const payload: NonNullable<HistoryDetail["workbook"]> = {
    question: "实收合计？", fileName: "渠道.csv",
    report: { summary: null, columns: ["金额"], rows: [[5]], inputRows: 1, query: "select 5", partial: false },
  };
  writeChat(
    /** 历史记录包含原始问题和结果，不含工作表原件。 */
    (db: DatabaseSync): void => {
      db.prepare(`INSERT INTO b1_workbook_history(id,owner,shop,period,as_of,updated_at,request_id,title,payload)
        VALUES(?,?,?,'week',?,?,?,?,?)`).run(id, owner, shop, asOf, asOf, randomUUID(), payload.question, JSON.stringify(payload));
    },
  );
  return id;
}

it("按业务轮次恢复旧追问，未过期和过期的问题都只读展示",
  /** 不启动执行进程，验证已答、待答和过期状态。 */
  async (): Promise<void> => {
    const { id } = sessionFixture({ waiting: true });
    const detail = await (await request("GET", "?sessionId=" + id)).json();
    expect(detail).toMatchObject({ session: { status: "interrupted", turns: [
      { question: "订单下降了吗？", responded: true },
      { question: "看午市", responded: true, clarification: { questionIds: [expect.any(String)], choiceIds: [[expect.any(String)]] } },
    ] } });
    expect(JSON.stringify(detail)).not.toContain("内部线程");
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(detail.session.turns[1].clarification.expiresAt) + 1);
    expect(historyDetail(owner, shop, id)).toMatchObject({
      status: "expired", notice: expect.stringContaining("超时"), turns: [{ responded: true }, { responded: true }],
    });
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("业务目录忽略旧实验会话，管理动作不改变业务时间或回源",
  /** 即使本地存在完整旧索引和可见正文，也只能访问业务会话与历史工作簿。 */
  async (): Promise<void> => {
    const { id } = sessionFixture();
    const old = randomUUID();
    writeChat(
      /** 在同一门店植入旧会话、历史和管理记录，校验新旧目录隔离。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='b1_host_sessions'").get()).toBeUndefined();
        db.exec(`CREATE TABLE b1_host_sessions(id TEXT PRIMARY KEY,owner TEXT,shop TEXT,datasource TEXT,period TEXT,as_of TEXT,upstream TEXT);
          CREATE TABLE b1_history_meta(session TEXT,title TEXT,updated_at TEXT,status TEXT);
          CREATE TABLE b1_history_turns(session TEXT,lease TEXT,native TEXT,visible TEXT)`);
        db.prepare(`INSERT INTO b1_host_sessions(id,owner,shop,datasource,period,as_of,upstream)
          VALUES(?,?,?,'source','week',?,'old')`).run(old, owner, shop, asOf);
        db.prepare("INSERT INTO b1_history_meta(session,title,updated_at,status) VALUES(?,'旧话题',?,'done')").run(old, asOf);
        db.prepare("INSERT INTO b1_history_turns(session,lease,native,visible) VALUES(?,'lease','old','{}')").run(old);
        db.prepare("INSERT INTO b1_session_management(session,display_title) VALUES(?,'旧标题')").run(old);
      },
    );
    expect(await (await request("GET")).json()).toMatchObject({ sessions: [{ id, title: "订单下降了吗？" }] });
    for (const method of ["GET", "DELETE"] as const) expect((await request(method, "?sessionId=" + old)).status).toBe(404);
    expect((await request("PATCH", "", { sessionId: old, action: "archive" })).status).toBe(404);
    /** 在同一业务会话上发起管理请求，核对置顶和归档动作的相互约束。 */
    const change = (action: string, title?: string): Promise<Response> => request("PATCH", "", { sessionId: id, action, title });
    const before = historyDetail(owner, shop, id);
    expect(before.turns).toMatchObject([{ responded: true }, { answer: "午市少了 3 单。" }]);
    expect((await change("rename", " ")).status).toBe(422);
    expect((await change("rename", "经营复核")).status).toBe(200);
    expect(await (await change("pin")).json()).toMatchObject({
      session: { title: "经营复核", pinnedAt: expect.any(String), updatedAt: before.updatedAt },
    });
    await change("archive");
    expect(await (await request("GET")).json()).toEqual({ sessions: [] });
    expect(await (await request("GET", "?archived=true")).json()).toMatchObject({ sessions: [{ id, archivedAt: expect.any(String) }] });
    expect((await change("pin")).status).toBe(409);
    await change("restore");
    expect(historyDetail(owner, shop, id)).toEqual({ ...before, title: "经营复核" });
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("本店仍可查看、重命名和删除旧单表记录，其他经营者和门店不能访问",
  /** 从真实历史接口读回旧版结果，确认无须重新分析，删除后清空工作簿正文。 */
  async (): Promise<void> => {
    const id = seedLegacyWorkbook();
    const query = "?sessionId=" + id;
    expect(await (await request("GET")).json()).toMatchObject({
      sessions: [{ id, kind: "workbook", fileName: "渠道.csv", status: "done" }],
    });
    expect(await (await request("GET", query)).json()).toMatchObject({
      session: { id, period: "week", asOf, workbook: {
        fileName: "渠道.csv", question: "实收合计？", report: { columns: ["金额"], rows: [[5]] },
      } },
    });
    const other = createShop(owner, { name: "另一门店", category: "hotel" }).merchant.id;
    expect((await request("GET", query, undefined, other)).status).toBe(404);
    expect((await request("DELETE", query, undefined, other)).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
    expect((await request("GET", query)).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
    expect((await request("PATCH", "", { sessionId: id, action: "rename", title: "人工标题" })).status).toBe(200);
    expect(historyDetail(owner, shop, id).title).toBe("人工标题");
    expect((await request("DELETE", query)).status).toBe(200);
    expect((await request("GET", query)).status).toBe(404);
    expect(await (await request("GET")).json()).toEqual({ sessions: [] });
    withShopDb(
      /** 旧版去重记录仍存在时也不得保留已删除的业务内容。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT title,payload FROM b1_workbook_history WHERE id=?").get(id)).toEqual({ title: "", payload: "" });
      },
    );
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("跨店历史与单店、单表隔离，门店归属改变后旧范围不能继续管理或删除",
  /** 通过真实跨店路由重算授权，覆盖流式订阅和删除事务使用的当前范围校验。 */
  async (): Promise<void> => {
    const other = createShop(owner, { name: "分店", category: "hotel" }).merchant.id;
    createShop("another", { name: "第三方", category: "hotel" });
    const single = sessionFixture();
    const workbookId = seedLegacyWorkbook();
    const group = sessionFixture({ group: [shop, other] });
    const path = origin + "/history?scopeKey=" + group.scope;
    expect(await (await getGroup(new Request(path))).json()).toMatchObject({ sessions: [{ id: group.id }] });
    for (const id of [single.id, workbookId]) {
      expect((await getGroup(new Request(path + "&sessionId=" + id))).status).toBe(404);
    }
    expect((await request("GET", "?sessionId=" + group.id)).status).toBe(404);
    for (const suffix of ["&shop=" + other, "&scopeKey=" + group.scope, "&datasource=x"]) {
      expect((await getGroup(new Request(path + suffix))).status).toBe(400);
    }
    /** 使用当前登录身份请求置顶跨店会话。 */
    const pin = (): Promise<Response> => changeGroup(new Request(path, {
      method: "PATCH", headers: { Origin: origin }, body: JSON.stringify({ sessionId: group.id, action: "pin" }),
    }));
    expect((await pin()).status).toBe(200);
    withShopDb(
      /** 在真实门店库模拟归属变更，两种授权均立即对原经营者失效。 */
      (db: DatabaseSync): void => {
        db.prepare("UPDATE shops SET owner=? WHERE id=?").run("another", other);
        expect(currentScope(db, owner, group.scope)).toBe(false);
        expect(currentScope(db, owner, other)).toBe(false);
        expect(currentScope(db, owner, shop)).toBe(true);
      },
    );
    expect((await getGroup(new Request(path))).status).toBe(409);
    expect((await pin()).status).toBe(409);
    const remove = new Request(path + "&sessionId=" + group.id, { method: "DELETE", headers: { Origin: origin } });
    expect((await removeGroup(remove)).status).toBe(409);
  },
);

it("停止检查后、删除事务前有新提交时保留原会话和新任务",
  /** 在删除等待期间发起同会话提交，验证最终写事务不会级联删除刚受理的任务。 */
  async (): Promise<void> => {
    const { id } = sessionFixture();
    const deletion = deleteHistory(owner, shop, id);
    vi.stubEnv("B1_WORKER_TOKEN", randomBytes(32).toString("hex"));
    const context = chatContext(new Request(origin + "/runs"), shop);
    const run = acceptChatRun({ processorId: fixtureProcessorId(), sessionId: id, message: "再看晚市" }, context, randomUUID());
    await expect(deletion).rejects.toMatchObject({ status: 409 });
    expect(historyDetail(owner, shop, id).turns.at(-1)?.runId).toBe(run.runId);
  },
);

it("删除已受理任务时停止运行，移除私有文件并保留共享文件和未绑定草稿",
  /** 让真实删除事务处理资料和运行外键，核对不会调用旧 Host 或删除门店资产。 */
  async (): Promise<void> => {
    const { id } = sessionFixture({ active: true });
    const draft = { draftId: randomUUID() };
    const ctx = { sessionId: id };
    const hidden = await saveWorkspaceUpload(owner, shop, ctx, new File(["私有"], "记录.txt"), "session", randomUUID());
    const shared = await saveWorkspaceUpload(owner, shop, ctx, new File(["共享"], "门店.txt"), "session", randomUUID());
    shareWorkspaceItem(owner, shop, ctx, shared.id);
    const fresh = await saveWorkspaceUpload(owner, shop, draft, new File(["草稿"], "草稿.txt"), "session", randomUUID());
    const query = "?sessionId=" + id;
    expect((await request("DELETE", query)).status).toBe(200);
    expect((await request("GET", query)).status).toBe(404);
    /** 删除后不能使用旧会话继续访问其私有原件。 */
    const open = (): void => { getWorkspaceItem(owner, shop, ctx, hidden.id); };
    expect(open).toThrow(expect.objectContaining({ status: 404 }));
    expect(getWorkspaceItem(owner, shop, {}, shared.id).scope).toBe("shop");
    expect(getWorkspaceItem(owner, shop, draft, fresh.id).id).toBe(fresh.id);
    withShopDb(
      /** 确认删除级联到业务运行及事件，其他业务表的外键保持有效。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT 1 FROM b1_runs WHERE session=?").get(id)).toBeUndefined();
        expect(db.prepare("SELECT 1 FROM b1_run_events").get()).toBeUndefined();
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      },
    );
    expect(fetch).not.toHaveBeenCalled();
  },
);
