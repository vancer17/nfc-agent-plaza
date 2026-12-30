// @vitest-environment node
/** B1 分析成果来源。通过真实目录检索、跨轮授权、成果发布与会话删除验证不同依赖的生命周期。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import ExcelJS from "exceljs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { workspaceMimes } from "@/domain/b1/workspace";
import { withShopDb } from "@/server/shops/store";
import { fieldOwner as owner, fieldShop, finishField, startField, type FieldJob } from "@/test/run-field";
import { storeExports } from "./analysis-export";
import { readRun, writeChat } from "./chat-store";
import { deleteHistory } from "./history";
import { runTool } from "./run-tools";
import {
  getWorkspaceAttachments, insertWorkspaceNote, saveWorkspaceUpload, shareWorkspaceItem, workspaceSchema,
} from "./workspace-store";

vi.mock("@/server/merchant-context",
  /** 仅替换商户登录解析，门店、会话和原件均由真实数据库校验。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);

let shop: string, close: () => void;
beforeEach(
  /** 每个样例使用独立的临时库和执行租约。 */
  (): void => { ({ shop, close } = fieldShop()); },
);
afterEach(
  /** 即使授权断言失败也清理样例门店。 */
  (): void => close(),
);

/** 按同一笔记编号递增版本，标题和正文选用可区分的关键词。 */
function revise(noteId: string, revision: number): string {
  return withShopDb(
    /** 直接使用经营笔记发布时的不可变版本写入逻辑。 */
    (db: DatabaseSync): string => {
      workspaceSchema(db);
      return insertWorkspaceNote(db, owner, shop, { noteId, revision, title: "排班提醒", markdown: "岗前培训日程 " + revision });
    },
  );
}

/** 通过受权的资料阅读工具把正文送入本轮。 */
async function read(job: FieldJob, id: string): Promise<string> {
  return runTool(job.access, randomUUID(), { kind: "file", name: "读取原件", input: { id } }, new AbortController().signal);
}

/** 用小型工作簿验证通用交付时固化的依赖，不让测试指定来源清单。 */
async function deliver(job: FieldJob): Promise<string> {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("销量").addRows([["合计"], [100]]);
  const bytes = Buffer.from(await book.xlsx.writeBuffer());
  const id = writeChat(
    /** 与实际交付共用事务内的版本登记、来源保存和可见性限制。 */
    (db: DatabaseSync): string => storeExports(db, readRun(db, job.runId), [
      { title: "销售分析.xlsx", mime: workspaceMimes[".xlsx"], bytes },
    ])[0].id,
  );
  finishField(job);
  shareWorkspaceItem(owner, shop, { sessionId: job.sessionId }, id);
  expect(getWorkspaceAttachments(owner, shop, {}, [id])[0].bytes.equals(bytes)).toBe(true);
  return id;
}

it.each(["目录", "标题匹配", "正文匹配", "读取正文"])("上轮%s中的笔记修订后，按实际内容交付情况核对已保存工作簿",
  /** 目录始终约束续聊，只有实读或依赖笔记内容的检索应影响下轮生成的成果。 */
  async (mode: string): Promise<void> => {
    const noteId = randomUUID(), note = revise(noteId, 1);
    const bill = await saveWorkspaceUpload(owner, shop, {}, new File(["销售额 100"], "销售账单.txt"), "shop", randomUUID());
    const job = startField(shop, {});
    const query = mode === "正文匹配" ? "岗前" : mode === "标题匹配" ? "排班" : "";
    expect(await runTool(job.access, randomUUID(), { kind: "search", name: "目录", input: { query } },
      new AbortController().signal)).toContain(note);
    if (mode === "读取正文") expect(await read(job, note)).toContain("培训日程");
    finishField(job);
    const next = startField(shop, { sessionId: job.sessionId, workspaceFileIds: [bill.id] });
    expect(next.native?.resume).toBeDefined();
    expect(await read(next, bill.id)).toContain("销售额 100");
    const saved = await deliver(next);
    revise(noteId, 2);
    /** 保留同一门店的实际下载校验，不凭来源表行数判断可读性。 */
    const download = (): void => { getWorkspaceAttachments(owner, shop, {}, [saved]); };
    if (mode === "正文匹配" || mode === "读取正文") expect(download).toThrow(expect.objectContaining({ status: 404 }));
    else expect(download).not.toThrow();
    const latest = startField(shop, { sessionId: job.sessionId });
    expect(latest.native?.resume).toBeUndefined();
    finishField(latest);
  },
);

it("跨轮再检索不会把已读版本降为目录项，删除会话仅保留成果所需的私有原件",
  /** 两份资料一起选中，只有一份实际读过，下一轮只浏览目录后交付。 */
  async (): Promise<void> => {
    const draftId = randomUUID();
    const bill = await saveWorkspaceUpload(owner, shop, { draftId }, new File(["销售额 100"], "销售.txt"), "session", randomUUID());
    const other = await saveWorkspaceUpload(owner, shop, { draftId }, new File(["开放日"], "排班.txt"), "session", randomUUID());
    const first = startField(shop, { draftId, workspaceFileIds: [bill.id, other.id] });
    expect(await read(first, bill.id)).toContain("销售额");
    finishField(first);
    const next = startField(shop, { sessionId: first.sessionId });
    expect(next.native?.resume).toBeDefined();
    expect(await runTool(next.access, randomUUID(), { kind: "search", name: "目录", input: { query: "" } },
      new AbortController().signal)).toContain(other.id);
    const saved = await deliver(next);
    await deleteHistory(owner, shop, first.sessionId);
    expect(getWorkspaceAttachments(owner, shop, {}, [saved])).toHaveLength(1);
    withShopDb(
      /** 检查真正删除未用私有行，同时解除所需私有来源与旧会话的可读关联。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT id,sessionId FROM b1_workspace_items WHERE scope='session'").all())
          .toEqual([{ id: bill.id, sessionId: null }]);
      },
    );
  },
);

it.each(["运行中", "已续存"])("旧版%s记录缺少内容标记时从严保留来源",
  /** 旧库升级及旧线程恢复，都不能仅凭当前输入未携带文件而放宽存量资料权限。 */
  async (mode: string): Promise<void> => {
    const noteId = randomUUID(), note = revise(noteId, 1);
    const first = startField(shop, { workspaceFileIds: [note] });
    if (mode === "已续存") finishField(first);
    withShopDb(
      /** 还原上线前的在途关系表或已续存的原生线程版本清单。 */
      (db: DatabaseSync): void => {
        if (mode === "运行中") db.exec("ALTER TABLE b1_run_context_files DROP COLUMN content");
        else db.prepare("UPDATE b1_session_context SET files=json_remove(files,'$[0].content') WHERE session=?").run(first.sessionId);
      },
    );
    const saved = await deliver(mode === "运行中" ? first : startField(shop, { sessionId: first.sessionId }));
    revise(noteId, 2);
    /** 升级后仍需检查实际来源版本。 */
    const download = (): void => { getWorkspaceAttachments(owner, shop, {}, [saved]); };
    expect(download).toThrow(expect.objectContaining({ status: 404 }));
  },
);
