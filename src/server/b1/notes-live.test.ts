// @vitest-environment node
/** B1 ReMe 独立验收。实际提炼与更正使用隔离数据库和本地服务端口，来源是本店业务轮次。 */
import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type { OperatingNote } from "@/domain/b1/operating-note";
import { createShop, withShopDb } from "@/server/shops/store";
import { fixtureProcessorId } from "@/test/b1-processor";
import { acceptChatRun } from "./chat-runs";
import { finish, readRun, writeChat } from "./chat-store";
import { getWorkspaceAttachments } from "./workspace-store";
import { containsInventedDate } from "./notes-reme";
import { listOperatingNotes, recallOperatingNoteFiles, saveOperatingNote } from "./notes";

it.skipIf(process.env.B1_NOTES_LIVE !== "1")("店主口述、时间更正与跨会话检索均使用本店实际发布的笔记版本",
  /** 本测试不提交真实模型问答，仅将已明确选择保存的合成原话发给专用提炼服务。 */
  async (): Promise<void> => {
    const shop = process.env.B1_REME_SHOP_ID;
    if (!shop?.endsWith("-accept") || !process.env.SHOP_DATA_DIR?.startsWith("/tmp/") || process.env.B1_REME_PORT === "2379") {
      throw new Error("实测须指定独立的临时数据库、验收门店及 ReMe 实例。");
    }
    vi.stubEnv("B1_WORKER_TOKEN", randomBytes(32).toString("hex"));
    const owner = "accept-memory-" + randomUUID();
    const seed = createShop(owner, { name: "经营笔记验收", category: "restaurant" });
    seed.merchant.id = shop;
    withShopDb(
      /** 将临时门店绑定到验收专用的 ReMe 目录。 */
      (db: DatabaseSync): void => {
        db.prepare("INSERT INTO shops(id,owner,config) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,config=excluded.config")
          .run(shop, owner, JSON.stringify(seed));
      },
    );
    const scope = { owner, scope: shop, shopIds: [shop] };
    /** 受理经营者原话并结束本轮业务，返回手工保存入口实际接受的会话与消息编号。 */
    function turn(message: string, sessionId?: string): { sessionId: string; turnId: string; requestId: string } {
      const current = acceptChatRun({ processorId: fixtureProcessorId(), message, sessionId }, scope, randomUUID());
      return writeChat(
        /** 诊断答案不参与笔记提炼。 */
        (db: DatabaseSync): { sessionId: string; turnId: string; requestId: string } => {
          const run = readRun(db, current.runId);
          finish(db, run, { status: "done", text: "核对结束。" });
          return { sessionId: run.session, turnId: run.turn_id, requestId: randomUUID() };
        },
      );
    }
    try {
      const first = "记下来：上周末宠物美容预约取消较多。店主猜测东门施工可能有关，目前没有核实。";
      const create = turn(first);
      const ack = await saveOperatingNote(owner, shop, create);
      expect(ack?.revision).toBe(1);
      expect(await saveOperatingNote(owner, shop, create)).toEqual(ack);
      const [a] = listOperatingNotes(owner, shop);
      expect(a.body).toMatch(/取消/);
      expect(a.sources.at(-1)?.text).toBe(first);
      const correction = "更正上次那条笔记：东门施工其实是本周三才开始，上周末尚未施工。取消原因仍未查明。";
      const edit = { ...turn(correction, create.sessionId), id: a.id, revision: 1 };
      const receipt = await saveOperatingNote(owner, shop, edit);
      expect(receipt?.revision).toBe(2);
      const [b] = listOperatingNotes(owner, shop);
      expect(b.revision).toBe(2);
      expect(b.body).toContain("周三");
      expect(containsInventedDate(a.body, a.sources)).toBe(false);
      expect(containsInventedDate(b.body, b.sources)).toBe(false);
      expect(b.workspaceFileId).not.toBe(a.workspaceFileId);
      expect(await saveOperatingNote(owner, shop, edit)).toEqual(receipt);
      const question = "上周末取消可能跟施工有关吗？";
      const other = turn(question);
      const recall = await recallOperatingNoteFiles(owner, shop, question);
      expect(recall).toEqual([b.workspaceFileId]);
      const [opened] = getWorkspaceAttachments(owner, shop, { sessionId: other.sessionId }, recall);
      expect(opened.item.version).toBe(2);
      expect(opened.bytes.toString()).toBe(b.body);
      expect(listOperatingNotes(owner, shop)).toHaveLength(1);
      const secondStore = createShop(owner, { name: "笔记隔离验收", category: "restaurant" }).merchant.id;
      expect(listOperatingNotes(owner, secondStore)).toHaveLength(0);
      expect(
        /** 其他经营者不能浏览验收门店的笔记。 */
        (): OperatingNote[] => listOperatingNotes("different-owner", shop),
      ).toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  }, 420000,
);
