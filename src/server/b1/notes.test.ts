// @vitest-environment node
/** 经营笔记故障重试、权限与并存的新旧版本在隔离数据库中验证。 */
import { fixtureProcessorId } from "@/test/b1-processor";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach,beforeEach,expect,it,vi } from "vitest";
import { GET, POST, PUT } from "@/app/api/merchant/shops/[id]/diagnosis/notes/route";
import { POST as execute } from "@/app/api/internal/b1/execution/route";
import { getServerRuntimeConfig } from "@/config/runtime";
import { createShop,withShopDb } from "@/server/shops/store";
import { acceptChatRun, stopChatRun } from "./chat-runs";
import { finish, readRun, writeChat } from "./chat-store";
import { chatContext, groupPageScope } from "./group-scope";
import { deleteHistory } from "./history";
import {
  listOperatingNotes, noteCapturePreference, noteCaptureState, processNoteCapture, readOperatingNote,
  recallOperatingNoteFiles, saveOperatingNote,
} from "./notes";
import { containsInventedDate,distillOperatingNote } from "./notes-reme";
import { getWorkspaceItem, saveWorkspaceUpload } from "./workspace-store";

vi.mock("@/server/merchant-context",
  /** 用隔离门店的经营者登录，门店归属和会话授权仍由真实数据库判定。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);
vi.mock("./notes-reme",async orig=>({...await orig<typeof import("./notes-reme")>(),distillOperatingNote:vi.fn(),searchReMe:vi.fn().mockResolvedValue([])}));
const owner="验收经营者";
let path:string,shop:string;
beforeEach(()=>{
  path=mkdtempSync(join(tmpdir(),"b1-notes-"));
  vi.stubEnv("SHOP_DATA_DIR",path);
  shop=createShop(owner,{category:"restaurant",name:"笔记验收"}).merchant.id;
  vi.stubEnv("B1_REME_SHOP_ID",shop);
  vi.mocked(distillOperatingNote).mockReset().mockImplementation(async(_s,_r,_c,sources)=>({
    title:"门店观察",body:sources.at(-1)!.text,path:"daily/2026-12-09/notes.md"}));
});
afterEach(()=>{rmSync(path,{recursive:true,force:true});vi.unstubAllEnvs()});

/** 从经营者界面使用的接口读取整理状态，或提交明确的设置及保存动作。 */
function request(sessionId: string, action?: { autoCapture: boolean } | { turnId: string }, target: string = shop): Promise<Response> {
  const origin = "https://example.test";
  const path = origin + "/api/merchant/shops/" + target + "/diagnosis/notes";
  const method = !action ? "GET" : "autoCapture" in action ? "PUT" : "POST";
  const req = new Request(action ? path : path + "?sessionId=" + sessionId, {
    method, headers: { Origin: origin },
    body: action && JSON.stringify({ sessionId, ...action, ...(method === "POST" ? { requestId: randomUUID() } : {}) }),
  });
  return ({ GET, PUT, POST })[method](req, { params: Promise.resolve({ id: target }) });
}

/** 通过实际受理和收尾事务保存一轮，故意修改展示字段以证明权限与来源依赖持久化输入。 */
function businessTurn(options: { file?: string; group?: string } = {}): { sessionId: string; turnId: string } {
  vi.stubEnv("B1_WORKER_TOKEN", randomBytes(32).toString("hex"));
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  const req = new Request("https://example.test/runs?scopeKey=" + options.group);
  const scope = chatContext(req, options.group ? undefined : shop);
  const { sessionId, runId } = acceptChatRun({
    processorId: fixtureProcessorId(), message: "周末施工影响东门通行。", workspaceFileIds: options.file ? [options.file] : [],
    evidenceScope: options.file ? "selectedFiles" : "store",
  }, scope, randomUUID());
  const turnId = writeChat(
    /** 已完成轮次的展示问题和范围被篡改后，不能用于扩大授权或改写原话。 */
    (db: DatabaseSync): string => {
      const run = readRun(db, runId);
      finish(db, run, { status: "done", text: "模型答复不作为经营者原话。" });
      db.prepare("UPDATE b1_runs SET visible=json_set(visible,'$.question','错误内容','$.evidenceScope','store') WHERE id=?")
        .run(runId);
      return run.turn_id;
    },
  );
  return { sessionId, turnId };
}

it("业务会话默认关闭自动整理，仍可明确保存本人本店已完成的门店轮次原话",
  /** 验证保存的来源和门店资料在原会话删除后仍能独立回看。 */
  async (): Promise<void> => {
    const { sessionId, turnId } = businessTurn();
    expect(await (await request(sessionId)).json()).toEqual({ notes: [], captureStatus: "idle", autoCapture: false });
    expect(await (await request(sessionId, { autoCapture: true })).json()).toEqual({ autoCapture: true });
    expect((await request(sessionId, { turnId: randomUUID() })).status).toBe(404);
    expect(distillOperatingNote).not.toHaveBeenCalled();
    const result = await request(sessionId, { turnId });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ note: {
      sources: [{ sessionId, turnId, text: "周末施工影响东门通行。" }],
    } });
    const saved = listOperatingNotes(owner, shop)[0];
    await deleteHistory(owner, shop, sessionId);
    expect((await request(sessionId)).status).toBe(404);
    expect(readOperatingNote(owner, shop, saved.id)).toEqual({ ...saved,
      sources: [{ ...saved.sources[0], sessionId: null, turnId: null }] });
    expect(getWorkspaceItem(owner, shop, {}, saved.workspaceFileId).scope).toBe("shop");
  },
);

it("笔记入口拒绝跨店、他店、其他经营者及仅附件轮次，拒绝后不调用提炼服务",
  /** 为同一经营者创建两个真实门店，核对业务范围与本轮授权各自生效。 */
  async (): Promise<void> => {
    const other = createShop(owner, { category: "restaurant", name: "另一店" }).merchant.id;
    const group = groupPageScope(owner, [{ id: shop }, { id: other }]).clientKey;
    const all = businessTurn({ group });
    expect((await request(all.sessionId)).status).toBe(404);
    expect((await request(all.sessionId, { turnId: all.turnId })).status).toBe(404);
    const file = await saveWorkspaceUpload(owner, shop, {}, new File(["门店观察"], "记录.txt"), "shop", randomUUID());
    const restricted = businessTurn({ file: file.id });
    expect((await request(restricted.sessionId, { turnId: restricted.turnId })).status).toBe(403);
    expect((await request(restricted.sessionId, undefined, other)).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", "其他经营者");
    expect((await request(restricted.sessionId)).status).toBe(404);
    expect(distillOperatingNote).not.toHaveBeenCalled();
  },
);

it("提炼期间删除业务会话时，原请求不能在会话删除后发布门店笔记",
  /** 让外部提炼在来源删除之后完成，验证写入事务确实重查来源。 */
  async (): Promise<void> => {
    const { sessionId, turnId } = businessTurn();
    vi.mocked(distillOperatingNote).mockImplementationOnce(
      /** 在模型挂起期间从真实业务仓储删除原会话。 */
      async (): ReturnType<typeof distillOperatingNote> => {
        await deleteHistory(owner, shop, sessionId);
        return { title: "施工", body: "周末施工", path: "daily/traffic.md" };
      },
    );
    expect((await request(sessionId, { turnId })).status).toBe(404);
    expect(listOperatingNotes(owner, shop)).toEqual([]);
  },
);

it("提炼失败不入目录；同请求可重试，旧版可查看，陈旧更正和其他经营者无法改写",async()=>{
  const request={requestId:randomUUID(),text:"店主猜测施工与取消增加有关，尚未核实"};
  vi.mocked(distillOperatingNote).mockRejectedValueOnce(new Error("模型不可用"));
  await expect(saveOperatingNote(owner,shop,request)).rejects.toThrow("模型不可用");
  expect(listOperatingNotes(owner,shop)).toEqual([]);
  const first=(await saveOperatingNote(owner,shop,request))!;
  expect((await saveOperatingNote(owner,shop,request))?.workspaceFileId).toBe(first.workspaceFileId);
  expect(distillOperatingNote).toHaveBeenCalledTimes(2);
  const edit={id:first.id,revision:1,text:"更正：施工本周三才开始。",requestId:randomUUID()};
  const next=(await saveOperatingNote(owner,shop,edit))!;
  expect(next.revision).toBe(2);
  expect(next.sources).toHaveLength(2);
  expect(readOperatingNote(owner,shop,first.id,1).body).toBe(first.body);
  await expect(saveOperatingNote(owner,shop,{...edit,requestId:randomUUID()})).rejects.toThrow("新版本");
  await expect(saveOperatingNote(owner,shop,{...request,text:"其他内容"})).rejects.toThrow("内容已变化");
  await expect(saveOperatingNote("其他经营者",shop,request)).rejects.toThrow();
  expect(distillOperatingNote).toHaveBeenCalledTimes(3);
});

it("保留相对时间，识别与原话无关的具体日历日期",()=>{
  const src=[{text:"本周三才开始",at:"2026-12-09T03:00:00Z",sessionId:null,turnId:null}];
  expect(containsInventedDate("12月7日已开工",src)).toBe(true);
  expect(containsInventedDate("本周三，2026-12-07开始",src)).toBe(true);
  expect(containsInventedDate("本周三才开始",src)).toBe(false);
  expect(containsInventedDate("2026/12/9开始",[{...src[0],text:"施工是在2026年12月09日开始的。"}])).toBe(false);
});

it("目录登记与业务笔记同事务，业务写入失败时没有残留文件，再试整笔提交",async()=>{
  const req={requestId:randomUUID(),text:"工作日营业时间调整到下午五点"};
  listOperatingNotes(owner,shop);
  withShopDb(db=>db.exec("CREATE TRIGGER fail_note BEFORE INSERT ON b1_operating_notes BEGIN SELECT RAISE(ABORT,'note storage offline'); END"));
  await expect(saveOperatingNote(owner,shop,req)).rejects.toThrow("note storage offline");
  expect(listOperatingNotes(owner,shop)).toEqual([]);
  withShopDb(db=>{
    const exists=db.prepare("SELECT 1 FROM sqlite_master WHERE name='b1_workspace_items'").get();
    expect(exists?Number(db.prepare("SELECT count(*) AS n FROM b1_workspace_items WHERE kind='note'").get()?.n):0).toBe(0);
    db.exec("DROP TRIGGER fail_note");
  });
  const committed=(await saveOperatingNote(owner,shop,req))!;
  const stored=withShopDb(db=>db.prepare("SELECT id FROM b1_workspace_items WHERE kind='note'").all());
  expect(stored.map(row=>row.id)).toEqual([committed.workspaceFileId]);
});

/** 接受结构化的单段原话许可，保留同一消息中未勾选的假设和转述供隔离断言。 */
function captureTurn(sessionId: string, stop: boolean = false): string {
  const captureText = "本周三东门施工。";
  const run = acceptChatRun({ processorId: fixtureProcessorId(), sessionId, captureText, message: "顾客转述：南门关了。不要保留猜测。" + captureText + "本轮估计三百人。" },
    chatContext(new Request("https://example.test/runs"), shop), randomUUID());
  if (stop) stopChatRun(owner, shop, run.runId);
  else writeChat(
    /** 仅成功完成的真实轮次可以被自动整理队列领取。 */
    (db: DatabaseSync): void => finish(db, readRun(db, run.runId), { status: "done", text: "模型回答。" }),
  );
  return run.runId;
}

it("会话开关不回扫历史，只有显式标记的商户原话在成功后可被整理",
  /** 关闭时、只有开关时、原话不匹配和停止后均不能提炼。 */
  async (): Promise<void> => {
    const { sessionId } = businessTurn();
    expect(
      /** 开关未开启时不能单独指定长期保存原话。 */
      (): string => captureTurn(sessionId),
    ).toThrow("请先开启");
    noteCapturePreference(owner, shop, sessionId, true);
    for (const message of ["店员说记住东门施工", "不要保存这条消息，东门施工"]) {
      const run = acceptChatRun({ processorId: fixtureProcessorId(), sessionId, message }, chatContext(new Request("https://example.test/runs"), shop), randomUUID());
      writeChat(
        /** 不给整段对话自动授权，即使模型声称已经保存也不会创建自动任务。 */
        (db: DatabaseSync): void => finish(db, readRun(db, run.runId), { status: "done", text: "已保存。" }),
      );
    }
    expect(await processNoteCapture(AbortSignal.timeout(5000))).toBe(false);
    expect(listOperatingNotes(owner, shop)).toEqual([]);
    expect(
      /** 伪造来源不能作为长期保存许可。 */
      (): unknown => acceptChatRun({ processorId: fixtureProcessorId(), sessionId, message: "只查看天气", captureText: "原文中没有这条" },
        chatContext(new Request("https://example.test/runs"), shop), randomUUID()),
    ).toThrow("核对允许整理的原话");
    captureTurn(sessionId, true);
    expect(await processNoteCapture(AbortSignal.timeout(5000))).toBe(false);
    expect(distillOperatingNote).not.toHaveBeenCalled();
    captureTurn(sessionId);
    expect(noteCaptureState(owner, shop, sessionId)).toMatchObject({ autoCapture: true, captureStatus: "running" });
    const response = await execute(new Request("https://example.test/api/internal/b1/execution", {
      method: "POST", headers: { authorization: "Bearer " + getServerRuntimeConfig().b1.workerToken },
      body: JSON.stringify({ op: "capture" }),
    }));
    expect(await response.json()).toEqual({ processed: true });
    expect(await processNoteCapture(AbortSignal.timeout(5000))).toBe(false);
    const [saved] = listOperatingNotes(owner, shop);
    expect(saved.sources.at(-1)?.text).toBe("本周三东门施工。");
    expect(vi.mocked(distillOperatingNote).mock.calls[0][3]).toEqual(saved.sources);
    expect(noteCaptureState(owner, shop, sessionId)).toMatchObject({ captureStatus: "idle", captureNotice: expect.stringContaining("已将") });
  },
);

it("撤销后重开、删除会话或变更门店归属都不能发布已经送去提炼的内容",
  /** 在外部提炼挂起时通过真实数据库改变授权，同时验证并发领取互斥。 */
  async (): Promise<void> => {
    const { sessionId } = businessTurn();
    noteCapturePreference(owner, shop, sessionId, true);
    for (const action of ["disable", "delete", "transfer"]) {
      const session = action === "disable" ? sessionId : businessTurn().sessionId;
      noteCapturePreference(owner, shop, session, true);
      captureTurn(session);
      const gate = Promise.withResolvers<Awaited<ReturnType<typeof distillOperatingNote>>>();
      vi.mocked(distillOperatingNote).mockReturnValueOnce(gate.promise);
      const active = processNoteCapture(AbortSignal.timeout(5000));
      expect(await processNoteCapture(AbortSignal.timeout(5000))).toBe(false);
      if (action === "disable") {
        noteCapturePreference(owner, shop, session, false);
        noteCapturePreference(owner, shop, session, true);
      } else if (action === "delete") await deleteHistory(owner, shop, session);
      else withShopDb(
        /** 保留旧会话但转移门店，模拟提炼期间经营权变更。 */
        (db: DatabaseSync): void => {
          db.prepare("UPDATE shops SET owner='新经营者' WHERE id=?").run(shop);
        },
      );
      gate.resolve({ title: "施工", body: "东门施工", path: "daily/traffic.md" });
      await active;
      withShopDb(
        /** 不读取已转让门店内容，只核对没有新增目录版本或遗留候选。 */
        (db: DatabaseSync): void => {
          expect(db.prepare("SELECT count(*) n FROM b1_operating_notes").get()?.n).toBe(0);
          expect(db.prepare("SELECT count(*) n FROM b1_note_captures").get()?.n).toBe(0);
        },
      );
    }
  },
);

it.each(["继续授权", "关闭再开", "租约过期", "日期重提炼"])("ReMe 每次发送前核验任务，%s",
  /** 使用真实服务适配器和本地 HTTP 接收端，首包在途时撤权，统计包含原话的提炼请求。 */
  async (scenario: string): Promise<void> => {
    const { sessionId } = businessTurn();
    noteCapturePreference(owner, shop, sessionId, true);
    const runId = captureTurn(sessionId);
    const reme = await vi.importActual<typeof import("./notes-reme")>("./notes-reme");
    vi.mocked(distillOperatingNote).mockImplementationOnce(reme.distillOperatingNote);
    const workspace = join(path, "reme", createHash("sha256").update(shop).digest("hex"));
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, ".access"), "fixture");
    const requests: string[] = [];
    let reads = 0;
    const server = createServer(
      /** 调用真实开关，随后返回可重试的服务错误或带有错误日期的笔记。 */
      (request: IncomingMessage, response: ServerResponse): void => {
        const chunks: Buffer[] = [];
        request.on("data",
          /** 只拼接本次合成消息，避免把商户数据写入日志。 */
          (chunk: Buffer): void => { chunks.push(chunk); },
        );
        request.on("end",
          /** 只有自动提炼请求携带原话，读取候选用两个独立的服务调用。 */
          (): void => {
            response.setHeader("content-type", "application/json");
            if (request.url === "/auto_memory") {
              requests.push(String(JSON.parse(Buffer.concat(chunks).toString()).session_id));
              if (scenario === "关闭再开") {
                noteCapturePreference(owner, shop, sessionId, false);
                noteCapturePreference(owner, shop, sessionId, true);
              } else if (scenario === "租约过期") withShopDb(
                /** 失租后即便任务仍标记为运行中也不得重复发送。 */
                (db: DatabaseSync): void => { db.prepare("UPDATE b1_note_captures SET lease=1 WHERE run=?").run(runId); },
              );
              const reply = scenario === "日期重提炼"
                ? { success: true, answer: "", metadata: { path: "daily/2026-12-09/note.md" } }
                : { success: false, answer: "function.arguments invalid JSON format" };
              response.end(JSON.stringify(reply));
            } else {
              if (++reads === 2) noteCapturePreference(owner, shop, sessionId, false);
              response.end(JSON.stringify({ success: true, answer: "# 施工\n2026年12月9日开工",
                metadata: { frontmatter: { session_id: requests[0] } } }));
            }
          },
        );
      },
    );
    await once(server.listen(0, "127.0.0.1"), "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("未能取得测试服务端口");
      vi.stubEnv("B1_REME_PORT", String(address.port));
      expect(await processNoteCapture(AbortSignal.timeout(5000))).toBe(true);
      expect(requests).toHaveLength(scenario === "继续授权" ? 2 : 1);
      expect(new Set(requests).size).toBe(1);
      if (scenario === "日期重提炼") expect(reads).toBe(2);
      expect(listOperatingNotes(owner, shop)).toEqual([]);
    } finally {
      await server[Symbol.asyncDispose]();
    }
  },
);

it("外部提炼成功但本地发布失败的候选不能召回，恢复后直接重试同一份内容",
  /** 工作区、经营账本与上游映射同一事务提交，不能从索引或原件绕过发布。 */
  async (): Promise<void> => {
    const { sessionId } = businessTurn();
    noteCapturePreference(owner, shop, sessionId, true);
    captureTurn(sessionId);
    withShopDb(
      /** 在外部提炼完成之后模拟本地索引映射写失败。 */
      (db: DatabaseSync): void => {
        db.exec("CREATE TRIGGER reject_publish BEFORE INSERT ON b1_note_reme_refs BEGIN SELECT RAISE(ABORT,'storage offline'); END");
      },
    );
    expect(await processNoteCapture(AbortSignal.timeout(5000))).toBe(true);
    expect(noteCaptureState(owner, shop, sessionId)).toMatchObject({ captureNotice: expect.stringContaining("未发布") });
    expect(listOperatingNotes(owner, shop)).toEqual([]);
    expect(await recallOperatingNoteFiles(owner, shop, "东门施工")).toEqual([]);
    withShopDb(
      /** 核对尚未发布的候选与失败状态仍可供重试使用。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT status,candidate FROM b1_note_captures").get()).toMatchObject({
          status: "failed", candidate: expect.stringContaining("施工"),
        });
        db.exec("DROP TRIGGER reject_publish");
      },
    );
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(Date.now() + 30_000);
    expect(await processNoteCapture(AbortSignal.timeout(5000))).toBe(true);
    expect(distillOperatingNote).toHaveBeenCalledTimes(1);
    expect(listOperatingNotes(owner, shop)).toHaveLength(1);
    expect(await processNoteCapture(AbortSignal.timeout(5000))).toBe(false);
  },
);

it("工作台轮询取消会撤下本次租约，恢复时重用外部请求键",
  /** 即便提炼端忽略取消并给出迟到结果，该响应也不能被提交。 */
  async (): Promise<void> => {
    const { sessionId } = businessTurn();
    noteCapturePreference(owner, shop, sessionId, true);
    captureTurn(sessionId);
    const controller = new AbortController();
    const active = processNoteCapture(controller.signal);
    controller.abort();
    await expect(active).rejects.toMatchObject({ name: "AbortError" });
    expect(listOperatingNotes(owner, shop)).toEqual([]);
    expect(await processNoteCapture(AbortSignal.timeout(5000))).toBe(true);
    const calls = vi.mocked(distillOperatingNote).mock.calls;
    expect(calls[0].at(-1)).toBe(controller.signal);
    expect(calls[0][1]).toBe(calls[1][1]);
    expect(listOperatingNotes(owner, shop)).toHaveLength(1);
  },
);
