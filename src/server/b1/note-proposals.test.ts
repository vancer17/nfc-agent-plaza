// @vitest-environment node
/** 以真实门店库、运行票据、工作区版本和商户路由验证笔记提案、决定、隔离及重试。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/merchant/shops/[id]/diagnosis/notes/route";
import type { NoteProposal } from "@/domain/b1/operating-note";
import { createShop, withShopDb } from "@/server/shops/store";
import { fieldOwner, fieldShop, fieldUpload, finishField, startField, type FieldJob } from "@/test/run-field";
import { controlRun } from "./chat-execution";
import { runEvents, stopChatRun } from "./chat-runs";
import { groupPageScope } from "./group-scope";
import { deleteHistory, historyDetail } from "./history";
import { listOperatingNotes, readOperatingNote, recallOperatingNoteFiles } from "./notes";
import { proposalSchema } from "./note-proposals";
import { runTool } from "./run-tools";
import { getWorkspaceAttachments } from "./workspace-store";

vi.mock("@/server/merchant-context",
  /** 模拟登录身份，权限和会话均通过实际商户路由校验。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);
let shop: string, close: () => void;
const source = "周末东门施工";
const message = "记住周末东门施工，再算本周客流。";
beforeEach(
  /** 无 ReMe 服务的门店也可确认草案，不应发生第二次提炼。 */
  (): void => {
    ({ shop, close } = fieldShop());
    vi.stubEnv("B1_REME_SHOP_ID", "unbound");
    vi.stubGlobal("fetch", vi.fn());
  },
);
afterEach(
  /** 释放隔离数据库及模拟登录态。 */
  (): void => close(),
);

/** 从工作台已经发布的历史卡片取摘要和版本，测试不得自行构造可确认的签名。 */
function preview(job: FieldJob): NoteProposal {
  const proposal = historyDetail(fieldOwner, shop, job.sessionId).turns.at(-1)?.noteProposals?.[0];
  if (!proposal) throw new Error("缺少已登记的笔记草案。");
  return proposal;
}

/** 使用本轮真实工具授权发起一次草案请求，不允许传入提交状态。 */
function propose(job: FieldJob, options: object = {}): Promise<string> {
  const input = proposalSchema.parse({ source, title: "东门通行", body: "周末东门施工，影响待核。", ...options });
  return runTool(job.access, randomUUID(), { kind: "proposal", name: "经营笔记草案", input }, AbortSignal.timeout(4000));
}

/** 登录态商户按卡片精确决定，允许测试替换摘要、门店或会话检查拒绝边界。 */
function decide(job: FieldJob, card: NoteProposal, options: object = {}, target: string = shop): Promise<Response> {
  const origin = "https://merchant.test";
  const request = new Request(origin + "/api/merchant/shops/" + target + "/diagnosis/notes", {
    method: "POST", headers: { origin }, body: JSON.stringify({
      sessionId: job.sessionId, proposalId: card.id, digest: card.digest, decision: "confirm", ...options,
    }),
  });
  return POST(request, { params: Promise.resolve({ id: target }) });
}

/** 打开目标原文登记已读依据，检索目录和猜测编号都不能作为修改授权。 */
async function openNote(job: FieldJob, id: string): Promise<void> {
  await runTool(job.access, randomUUID(), { kind: "file", name: "查阅笔记", input: { id } }, AbortSignal.timeout(4000));
}

it("混合任务的取数失败不吞掉草案，重新登录确认仍按展示原样发布一次",
  /** 拒绝伪造来源、摘要和正文，检查发布回执与独立门店资料在删除原会话后仍能核对。 */
  async (): Promise<void> => {
    const job = startField(shop, { message });
    await expect(propose(job, { source: "施工已经造成客流下降" })).rejects.toMatchObject({ status: 422 });
    expect(proposalSchema.safeParse({ source, title: "假笔记", body: "已保存", status: "confirmed" }).success).toBe(false);
    const result = await propose(job);
    const card = preview(job);
    expect(JSON.parse(result)).toEqual({ proposalId: card.id, status: "pending" });
    expect(await propose(job)).toBe(result);
    expect(listOperatingNotes(fieldOwner, shop)).toEqual([]);
    controlRun({ op: "report", runId: job.runId, attempt: job.attempt, ticket: job.ticket, eventKey: 2,
      event: { kind: "failed", reason: "runtime" } });
    await expect(propose(job)).rejects.toMatchObject({ status: 403 });
    expect((await decide(job, card, { body: "自行改写" })).status).toBe(422);
    expect((await decide(job, card, { digest: "0".repeat(64) })).status).toBe(409);
    expect((await decide(job, card, { sessionId: randomUUID() })).status).toBe(404);
    const other = createShop(fieldOwner, { name: "另一店", category: "hotel" }).merchant.id;
    expect((await decide(job, card, {}, other)).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", "其他账号");
    expect((await decide(job, card)).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", fieldOwner);
    expect(listOperatingNotes(fieldOwner, shop)).toEqual([]);
    const response = await decide(job, card);
    expect(response.status).toBe(200);
    const receipt = await response.json();
    const [saved] = listOperatingNotes(fieldOwner, shop);
    expect(receipt.proposal).toEqual({ ...card, status: "confirmed", saved: { id: saved.id, revision: 1 } });
    expect(preview(job)).toEqual(receipt.proposal);
    const replay = await runEvents(fieldOwner, shop, job.runId, 0, AbortSignal.timeout(2000)).text();
    expect(replay).toContain('"status":"confirmed"');
    expect(replay).not.toContain('"status":"pending"');
    expect(saved).toMatchObject({ title: card.title, body: card.body, sources: [{ text: source, sessionId: job.sessionId }] });
    expect((await (await decide(job, card)).json())).toEqual(receipt);
    expect((await decide(job, card, { decision: "reject" })).status).toBe(409);
    expect(listOperatingNotes(fieldOwner, shop)).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
    await deleteHistory(fieldOwner, shop, job.sessionId);
    expect((await decide(job, card)).status).toBe(404);
    expect(getWorkspaceAttachments(fieldOwner, shop, {}, [saved.workspaceFileId])[0].bytes.toString()).toBe(card.body);
    expect(readOperatingNote(fieldOwner, shop, saved.id)).toEqual({ ...saved,
      sources: [{ ...saved.sources[0], sessionId: null, turnId: null }] });
    expect(await recallOperatingNoteFiles(fieldOwner, shop, "东门施工")).toEqual([saved.workspaceFileId]);
  },
);

it("更正必须打开目标的当前版本，竞争提交后旧草案不可覆盖新版本",
  /** 只有真实的本店已读版本可更正，显示原文、保留前版，拒绝陈旧或猜测的目标。 */
  async (): Promise<void> => {
    const first = startField(shop, { message });
    await propose(first);
    finishField(first);
    expect((await decide(first, preview(first))).status).toBe(200);
    const [old] = listOperatingNotes(fieldOwner, shop);
    const target = { fileId: old.workspaceFileId, revision: old.revision };
    const edit = { source: "周三才开始施工", title: "施工时间更正", body: "东门周三才开始施工。", target };
    const left = startField(shop, { message: "更正东门笔记，周三才开始施工。" });
    await expect(propose(left, edit)).rejects.toMatchObject({ status: 409 });
    await openNote(left, target.fileId);
    await expect(propose(left, { ...edit, target: { ...target, revision: 2 } })).rejects.toMatchObject({ status: 409 });
    await propose(left, edit);
    finishField(left);
    const card = preview(left);
    expect(card.target).toEqual({ id: old.id, title: old.title, body: old.body, revision: 1 });
    const right = startField(shop, { message: edit.source });
    await openNote(right, target.fileId);
    await propose(right, { ...edit, body: "另一种表述" });
    finishField(right);
    expect((await decide(left, card)).status).toBe(200);
    const revised = readOperatingNote(fieldOwner, shop, old.id);
    expect(revised).toMatchObject({ revision: 2, title: edit.title, body: edit.body,
      sources: [old.sources[0], { text: edit.source, sessionId: left.sessionId }] });
    expect(revised.workspaceFileId).not.toBe(old.workspaceFileId);
    expect(preview(right).status).toBe("superseded");
    expect((await decide(right, preview(right))).status).toBe(409);
    expect(readOperatingNote(fieldOwner, shop, old.id, 1)).toEqual(old);
  },
);

it("拒绝、过期和停止都不会生成笔记，跨店与仅附件不能生成提案",
  /** 通过真实范围、运行和到期时间检查，不依靠工具注册层隐藏按钮。 */
  async (): Promise<void> => {
    const first = startField(shop, { message });
    await propose(first);
    const rejected = preview(first);
    finishField(first);
    for (let i = 0; i < 2; i++) {
      expect(await (await decide(first, rejected, { decision: "reject" })).json()).toMatchObject({ proposal: { status: "cancelled" } });
    }
    expect((await decide(first, rejected)).status).toBe(409);
    const second = startField(shop, { message });
    await propose(second);
    finishField(second);
    const expired = preview(second);
    {
      using clock = vi.spyOn(Date, "now");
      clock.mockReturnValue(Date.parse(expired.expiresAt));
      expect(preview(second).status).toBe("expired");
      expect((await decide(second, expired)).status).toBe(409);
    }
    const { job } = await fieldUpload(shop, new File(["内容"], "文本.txt"), "selectedFiles");
    await expect(propose(job, { source: "核查现场资料" })).rejects.toMatchObject({ status: 403 });
    finishField(job);
    const branch = createShop(fieldOwner, { name: "另一店", category: "hotel" }).merchant.id;
    const group = startField(shop, { message }, groupPageScope(fieldOwner, [{ id: shop }, { id: branch }]).clientKey);
    await expect(propose(group)).rejects.toMatchObject({ status: 403 });
    finishField(group);
    const stopped = startField(shop, { message });
    await propose(stopped);
    const before = preview(stopped);
    stopChatRun(fieldOwner, shop, stopped.runId);
    expect(preview(stopped).status).toBe("cancelled");
    expect((await decide(stopped, before)).status).toBe(409);
    expect(listOperatingNotes(fieldOwner, shop)).toEqual([]);
  },
);

it("发布事务失败时原分析和待确认草案都保留，重试只写入一个版本",
  /** 触发真实 SQLite 写失败，再恢复目录和笔记的原子提交。 */
  async (): Promise<void> => {
    const job = startField(shop, { message });
    await propose(job);
    finishField(job);
    const card = preview(job);
    withShopDb(
      /** 故意令业务表在目录写入后失败。 */
      (db: DatabaseSync): void => {
        db.exec("CREATE TRIGGER reject_note BEFORE INSERT ON b1_operating_notes BEGIN SELECT RAISE(ABORT,'test failure'); END");
      },
    );
    expect((await decide(job, card)).status).toBe(500);
    expect(preview(job)).toEqual(card);
    expect(historyDetail(fieldOwner, shop, job.sessionId).turns[0].answer).toBe("资料核对完成。");
    withShopDb(
      /** 事务回滚后应当没有孤立的工作区笔记。 */
      (db: DatabaseSync): void => {
        const workspace = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='b1_workspace_items'").get();
        if (workspace) expect(db.prepare("SELECT count(*) n FROM b1_workspace_items WHERE kind='note'").get()?.n).toBe(0);
        db.exec("DROP TRIGGER reject_note");
      },
    );
    expect((await decide(job, card)).status).toBe(200);
    expect(listOperatingNotes(fieldOwner, shop)).toHaveLength(1);
  },
);

it("追问的模型选项不能当作经营者原话，确认前还要重查持久化输入",
  /** 使用实际提问和补充消息，展示文字包含选项与自由文本，只有本轮手输部分可作为提案来源。 */
  async (): Promise<void> => {
    const first = startField(shop, { message: "帮我核对门口通行情况" });
    await runTool(first.access, randomUUID(), { kind: "ask", name: "核对",
      input: { title: "请核对施工范围", questions: [{ question: "哪一侧入口？", choices: ["东门", "西门"], multiSelect: false }] },
    }, AbortSignal.timeout(4000));
    const pending = historyDetail(fieldOwner, shop, first.sessionId).turns[0].clarification;
    if (!pending) throw new Error("缺少待答事项。");
    const text = "施工从周三开始";
    const reply = startField(shop, { sessionId: first.sessionId, clarificationId: pending.id, message: "东门 · " + text,
      responses: [{ questionId: pending.questionIds[0], choiceIds: [pending.choiceIds[0][0]], text }] });
    await expect(propose(reply, { source: "东门" })).rejects.toMatchObject({ status: 422 });
    await expect(propose(reply, { source: "门口通行" })).rejects.toMatchObject({ status: 422 });
    await propose(reply, { source: text, body: text });
    const card = preview(reply);
    finishField(reply);
    withShopDb(
      /** 保留展示卡片不变，模拟服务端原话已经撤下，不能从历史气泡反向恢复许可。 */
      (db: DatabaseSync): void => {
        db.prepare("UPDATE b1_runs SET input=json_set(input,'$.message','已撤下') WHERE id=?").run(reply.runId);
      },
    );
    expect((await decide(reply, card)).status).toBe(422);
    expect(listOperatingNotes(fieldOwner, shop)).toEqual([]);
  },
);
