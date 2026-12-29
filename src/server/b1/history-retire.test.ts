// @vitest-environment node
/** B1 旧会话离线退役演练。真实子进程、WAL 数据库和环回服务，不读取部署配置或连接线上服务。 */
import { execFile, type ExecFileException } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { insertWorkspaceItem, insertWorkspaceNote, workspaceStorageSchema } from "./workspace-storage";
import { noteSchema } from "./notes";

const owner = "offline-merchant", shop = "fixture-shop";
const group = "b1:all:all-fixture:" + Buffer.from(owner).toString("base64url");
let root: string, db: DatabaseSync, path: string, session: string, second: string, current: string, note: string;
beforeEach(
  /** 构造两个旧范围、一个当前会话和既有业务表，让在线备份必须读取未检查点的 WAL。 */
  (): void => {
    root = mkdtempSync(join(tmpdir(), "b1-retire-"));
    path = join(root, "shops.sqlite");
    db = new DatabaseSync(path);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE shops(id TEXT PRIMARY KEY,owner TEXT);
      CREATE TABLE b1_host_sessions(id TEXT PRIMARY KEY,owner TEXT,shop TEXT,datasource TEXT,upstream TEXT DEFAULT '',
        active TEXT DEFAULT '',until_ms INTEGER DEFAULT 0,lease TEXT DEFAULT '');
      CREATE TABLE b1_store_access(session TEXT PRIMARY KEY,token_hash TEXT);
      CREATE TABLE b1_map_access(session TEXT PRIMARY KEY,token_hash TEXT);
      CREATE TABLE b1_chat_runs(id TEXT PRIMARY KEY,session TEXT REFERENCES b1_host_sessions(id),status TEXT);
      CREATE TABLE b1_chat_run_events(run TEXT REFERENCES b1_chat_runs(id),payload TEXT);
      CREATE TABLE b1_history_turns(session TEXT REFERENCES b1_host_sessions(id),visible TEXT);
      CREATE TABLE b1_history_meta(session TEXT REFERENCES b1_host_sessions(id));
      CREATE TABLE b1_workspace_capture_gaps(owner TEXT,shop TEXT,sessionId TEXT,turnId TEXT,path TEXT,reason TEXT,
        PRIMARY KEY(owner,shop,sessionId,turnId,path));
      CREATE TABLE b1_sessions(id TEXT PRIMARY KEY);
      CREATE TABLE b1_workbook_history(id TEXT PRIMARY KEY);
      CREATE TABLE b1_chat_measures(amount INTEGER); INSERT INTO b1_chat_measures VALUES(18);
      CREATE TABLE b1_inputs(raw TEXT); INSERT INTO b1_inputs VALUES('不能外发的业务输入')`);
    db.prepare("INSERT INTO shops VALUES(?,?)").run(shop, owner);
    session = randomUUID();
    second = randomUUID();
    current = randomUUID();
    note = randomUUID();
    db.prepare("INSERT INTO b1_sessions VALUES(?)").run(current);
    db.prepare("INSERT INTO b1_workbook_history VALUES(?)").run(randomUUID());
    for (const id of [session, second]) {
      db.prepare("INSERT INTO b1_host_sessions(id,owner,shop,datasource) VALUES(?,?,?,'test-source')")
        .run(id, id === second ? group : owner, shop);
      db.prepare("INSERT INTO b1_store_access VALUES(?,'credential-marker')").run(id);
      db.prepare("INSERT INTO b1_map_access VALUES(?,'credential-marker')").run(id);
      db.prepare("INSERT INTO b1_history_meta VALUES(?)").run(id);
      db.prepare("INSERT INTO b1_history_turns VALUES(?,'不能外发的原话')").run(id);
      db.prepare("INSERT INTO b1_chat_runs VALUES(?,?,'done')").run(id, id);
      db.prepare("INSERT INTO b1_chat_run_events VALUES(?,'私有业务事件')").run(id);
    }
    noteSchema(db);
    db.prepare(`INSERT INTO b1_operating_notes(owner,shop,id,version,title,body,sources,created,request_key)
      VALUES(?,?,?,1,'原始笔记','历史经营原话',?,?,?)`).run(owner, shop, note,
      JSON.stringify([{ text: "历史经营原话", sessionId: session, turnId: "old-turn", at: null }]), new Date().toISOString(), randomUUID());
    db.prepare("INSERT INTO b1_note_reme_refs VALUES(?,?,?,1,'daily/existing.md')").run(owner, shop, note);
  },
);
afterEach(
  /** 只回收本用例的独立目录，保持原数据库和演练副本在断言期间同时可读。 */
  (): void => {
    db.close();
    rmSync(root, { force: true, recursive: true });
  },
);

/** 使用实际命令行入口，子进程不继承部署凭据。所有操作均显式传入本用例的数据库路径。 */
function command(...args: string[]): Promise<{ code: number | string; output: string }> {
  return new Promise(
    /** 保留非零退出码和公开输出以核对未完成记录。 */
    (resolve: (value: { code: number | string; output: string }) => void): void => {
      execFile(process.execPath, ["scripts/b1-worker/retire.mts", "--db", path, ...args], {
        timeout: 12000, encoding: "utf8", env: { NODE_ENV: "test" },
      },
      /** 不截断用例断言所需的进程退出原因。 */
      (error: ExecFileException | null, stdout: string, stderr: string): void => {
        resolve({ code: error ? error.code ?? "interrupted" : 0, output: stdout + stderr });
      });
    },
  );
}

it("默认只读且必须逐个指定旧会话，在独立恢复库上演练不触及原库",
  /** 核对备份含旧数据、恢复副本已清理，旧跨店和单店分别枚举，正文和凭证均不进入输出。 */
  async (): Promise<void> => {
    const plan = await command();
    expect(plan.code).toBe(0);
    expect(plan.output).toContain('"session":"' + second + '","group":true');
    expect(plan.output).not.toMatch(/credential-marker|不能外发|私有业务事件|offline-merchant/);
    const dir = join(root, "rehearsal");
    expect((await command("--apply", dir)).code).toBe(1);
    expect(existsSync(dir)).toBe(false);
    expect((await command("--session", second, "--rehearse", dir)).code).toBe(0);
    const original = new DatabaseSync(join(dir, "before.sqlite"), { readOnly: true });
    const restored = new DatabaseSync(join(dir, "restore.sqlite"), { readOnly: true });
    try {
      expect(original.prepare("SELECT count(*) n FROM b1_host_sessions").get()?.n).toBe(2);
      expect(restored.prepare("SELECT id FROM b1_host_sessions").all()).toEqual([{ id: session }]);
      expect(restored.prepare("SELECT * FROM b1_chat_measures").get()?.amount).toBe(18);
      expect(restored.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      original.close();
      restored.close();
    }
    expect(db.prepare("SELECT count(*) n FROM b1_host_sessions").get()?.n).toBe(2);
    expect((await command("--session", second, "--apply", dir)).code).toBe(1);
  }, 20000,
);

it("按会话移除授权、任务和临时内容，保留共享报告依赖、草稿与各版笔记",
  /** 清理后私有原件只能经共享报告取得，笔记补发不改写经营者原话。 */
  async (): Promise<void> => {
    workspaceStorageSchema(db);
    for (const [title, body] of [["一号", "共享内容"], ["二号", "另一版"]]) {
      insertWorkspaceItem(db, owner, shop, { origin: title, kind: "upload", scope: "session", title, sessionId: session,
        mime: "text/plain", bytes: Buffer.from(body) });
    }
    const source = insertWorkspaceItem(db, owner, shop, { origin: "source", kind: "upload", scope: "session", title: "私有依据",
      sessionId: session, mime: "text/plain", bytes: Buffer.from("共享内容") });
    const report = insertWorkspaceItem(db, owner, shop, { origin: "report", kind: "result", scope: "shop", title: "报告",
      sessionId: session, turnId: "shared", mime: "text/html", bytes: Buffer.from("报告") });
    db.prepare("INSERT INTO b1_workspace_sources VALUES(?,?)").run(report, source);
    db.prepare("INSERT INTO b1_workspace_turn_refs VALUES(?,'shared',?)").run(session, source);
    db.prepare("INSERT INTO b1_workspace_capture_gaps VALUES(?,?,?,'other','private.csv','未归档')").run(owner, shop, session);
    const draft = insertWorkspaceItem(db, owner, shop, { origin: "draft", kind: "upload", scope: "session", title: "未提交",
      draftId: randomUUID(), mime: "text/plain", bytes: Buffer.from("草稿") });
    const dir = join(root, "apply");
    const result = await command("--session", session, "--apply", dir);
    expect(result.code).toBe(0);
    expect(db.prepare("SELECT id FROM b1_host_sessions").all()).toEqual([{ id: second }]);
    for (const name of ["b1_store_access", "b1_map_access", "b1_chat_runs", "b1_history_turns", "b1_history_meta"]) {
      expect(db.prepare("SELECT session FROM " + name).all()).toEqual([{ session: second }]);
    }
    expect(db.prepare("SELECT run FROM b1_chat_run_events").all()).toEqual([{ run: second }]);
    expect(db.prepare("SELECT id FROM b1_sessions").get()?.id).toBe(current);
    expect(db.prepare("SELECT count(*) n FROM b1_workbook_history").get()?.n).toBe(1);
    expect(db.prepare("SELECT id FROM b1_workspace_items WHERE draftId IS NOT NULL").get()?.id).toBe(draft);
    expect(db.prepare("SELECT sessionId,scope FROM b1_workspace_items WHERE id=?").get(source)).toEqual({ sessionId: null, scope: "session" });
    expect(db.prepare("SELECT * FROM b1_workspace_sources").get()).toEqual({ item: report, source });
    expect(db.prepare("SELECT * FROM b1_workspace_capture_gaps").get()).toBeUndefined();
    expect(db.prepare("SELECT count(*) n FROM b1_workspace_blobs WHERE bytes=?").get(Buffer.from("共享内容"))?.n).toBe(1);
    expect(db.prepare("SELECT count(*) n FROM b1_workspace_blobs WHERE bytes=?").get(Buffer.from("另一版"))?.n).toBe(0);
    expect(db.prepare(`SELECT w.scope,w.sessionId,w.sourceNoteId,n.sources FROM b1_workspace_items w
      JOIN b1_operating_notes n ON w.id=n.workspace_id`).get()).toMatchObject({
      scope: "shop", sessionId: null, sourceNoteId: note, sources: expect.stringContaining("历史经营原话"),
    });
    expect(db.prepare("SELECT path FROM b1_note_reme_refs").get()?.path).toBe("daily/existing.md");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  },
);

it("逐版补齐核准会话的经营笔记，复用中断前已登记的原件，不触及其他来源",
  /** 模拟笔记账本提交后，首版只缺回填，修订版尚未写文件的两种旧故障。 */
  async (): Promise<void> => {
    workspaceStorageSchema(db);
    const first = insertWorkspaceNote(db, owner, shop, {
      noteId: note, revision: 1, title: "原始笔记", markdown: "历史经营原话",
    });
    const add = db.prepare(`INSERT INTO b1_operating_notes(owner,shop,id,version,title,body,sources,created,request_key)
      VALUES(?,?,?,?,?,?,?,?,?)`);
    const revision = JSON.stringify([
      { text: "历史经营原话", sessionId: session, turnId: "old-turn", at: null },
      { text: "店主手工更正", sessionId: null, turnId: null, at: null },
    ]);
    add.run(owner, shop, note, 2, "补充", "修订正文", revision, "created", randomUUID());
    const another = randomUUID();
    add.run(owner, shop, another, 1, "手工记录", "待核实原件", JSON.stringify([
      { text: "其他手工记录", sessionId: null, turnId: null, at: null },
    ]), "created", randomUUID());
    expect((await command("--session", session, "--apply", join(root, "republish"))).code).toBe(0);
    const versions = db.prepare(`SELECT n.version,n.workspace_id,n.sources,b.bytes FROM b1_operating_notes n
      JOIN b1_workspace_items w ON n.workspace_id=w.id JOIN b1_workspace_blobs b ON b.digest=w.digest
      WHERE n.id=? ORDER BY n.version`).all(note);
    expect(versions).toHaveLength(2);
    expect(versions[0]).toMatchObject({ version: 1, workspace_id: first });
    expect(versions[1]).toMatchObject({ version: 2, sources: revision, bytes: new Uint8Array(Buffer.from("修订正文")) });
    expect(db.prepare("SELECT count(*) n FROM b1_workspace_items WHERE kind='note'").get()?.n).toBe(2);
    expect(db.prepare("SELECT workspace_id FROM b1_operating_notes WHERE id=?").get(another)?.workspace_id).toBe("");
  },
);

it("恢复副本中发生未预期的级联删除时整笔回滚，原库连授权也不改动",
  /** 模拟其他模块错误绑定的删除触发器，检验资料补发和旧会话清理确实共用一个事务。 */
  async (): Promise<void> => {
    db.exec("CREATE TRIGGER misplaced AFTER DELETE ON b1_host_sessions BEGIN DELETE FROM b1_chat_measures; END");
    const dir = join(root, "protected");
    const result = await command("--session", session, "--apply", dir);
    expect(result.code).toBe(2);
    expect(result.output).toContain("rehearsal-failed");
    const restored = new DatabaseSync(join(dir, "restore.sqlite"), { readOnly: true });
    try {
      for (const copy of [db, restored]) {
        expect(copy.prepare("SELECT amount FROM b1_chat_measures").get()?.amount).toBe(18);
        expect(copy.prepare("SELECT workspace_id FROM b1_operating_notes").get()?.workspace_id).toBe("");
        expect(copy.prepare("SELECT 1 FROM b1_host_sessions WHERE id=?").get(session)).toBeDefined();
      }
      expect(db.prepare("SELECT 1 FROM b1_store_access WHERE session=?").get(session)).toBeDefined();
    } finally { restored.close(); }
  },
);

it("不清理活动任务、有待处理笔记的旧会话和新会话",
  /** 拒绝未排空的写入，不撤销其他业务会话的凭据。 */
  async (): Promise<void> => {
    db.prepare("UPDATE b1_chat_runs SET status='running' WHERE session=?").run(session);
    db.prepare(`INSERT INTO b1_note_jobs(owner,shop,request_key,fingerprint,created,lease,status,session)
      VALUES(?,?,'key','input','created',0,'running',?)`).run(group, shop, second);
    const result = await command("--session", session, "--session", second, "--session", current, "--apply", join(root, "blocked"));
    expect(result.code).toBe(2);
    expect(result.output).toContain("run-not-drained");
    expect(result.output).toContain("notes-not-drained");
    expect(result.output).toContain("not-legacy");
    expect(db.prepare("SELECT count(*) n FROM b1_store_access").get()?.n).toBe(2);
    expect(db.prepare("SELECT count(*) n FROM b1_host_sessions").get()?.n).toBe(2);
  },
);

it("纯私有过程文件和私有成果的归档缺口随已核准的旧会话清理",
  /** 同一门店的缺口仅清理明确列入清单的会话，不因为存在缺口就丢弃其他会话。 */
  async (): Promise<void> => {
    workspaceStorageSchema(db);
    for (const kind of ["process", "result"] as const) {
      insertWorkspaceItem(db, owner, shop, { origin: kind, kind, scope: "session", title: kind,
        sessionId: session, turnId: "private", mime: "text/plain", bytes: Buffer.from(kind) });
    }
    const insert = db.prepare("INSERT INTO b1_workspace_capture_gaps VALUES(?,?,?,'private',?,'未归档')");
    insert.run(owner, shop, session, "missing.csv");
    insert.run(owner, shop, session, "other.csv");
    insert.run(group, shop, second, "outside.csv");
    const result = await command("--session", session, "--apply", join(root, "private"));
    expect(result.code).toBe(0);
    expect(db.prepare("SELECT sessionId FROM b1_workspace_capture_gaps").all()).toEqual([{ sessionId: second }]);
    expect(db.prepare("SELECT 1 FROM b1_workspace_items WHERE sessionId=?").get(session)).toBeUndefined();
    expect(db.prepare("SELECT id FROM b1_host_sessions").all()).toEqual([{ id: second }]);
  },
);

it("拒绝同号的业务会话和未完成归档的旧共享成果",
  /** 即使操作人显式指定旧编号，仍应在访问远端和撤权前核实资料完整性与编号唯一性。 */
  async (): Promise<void> => {
    db.prepare("INSERT INTO b1_sessions VALUES(?)").run(second);
    workspaceStorageSchema(db);
    insertWorkspaceItem(db, owner, shop, { origin: "report", kind: "result", scope: "shop", title: "共享报告",
      sessionId: session, turnId: "shared", mime: "text/html", bytes: Buffer.from("报告") });
    db.prepare("INSERT INTO b1_workspace_capture_gaps VALUES(?,?,?,'shared','missing.csv','未归档')").run(owner, shop, session);
    const result = await command("--session", session, "--session", second, "--apply", join(root, "collision"));
    expect(result.code).toBe(2);
    expect(result.output).toContain("id-collision");
    expect(result.output).toContain("missing-archive");
    expect(db.prepare("SELECT count(*) n FROM b1_map_access").get()?.n).toBe(2);
    expect(db.prepare("SELECT count(*) n FROM b1_host_sessions").get()?.n).toBe(2);
  },
);

it("共享成果缺少已登记的来源关联或原件时不可撤权",
  /** 补齐关系后仍检查来源 BLOB 内容，避免删除唯一可补件的远端线程。 */
  async (): Promise<void> => {
    workspaceStorageSchema(db);
    const report = insertWorkspaceItem(db, owner, shop, { origin: "report", kind: "result", scope: "shop", title: "报告",
      sessionId: session, turnId: "shared", mime: "text/html", bytes: Buffer.from("报告") });
    const source = insertWorkspaceItem(db, owner, shop, { origin: "file", kind: "process", scope: "session", title: "来源",
      sessionId: session, turnId: "shared", mime: "text/plain", bytes: Buffer.from("归档") });
    db.prepare("INSERT INTO b1_workspace_turn_refs VALUES(?,'shared',?)").run(session, source);
    const broken = await command("--session", session, "--apply", join(root, "missing-edge"));
    expect(broken.code).toBe(2);
    expect(broken.output).toContain("missing-archive");
    db.prepare("INSERT INTO b1_workspace_sources VALUES(?,?)").run(report, source);
    db.prepare("UPDATE b1_workspace_blobs SET bytes=? WHERE digest=(SELECT digest FROM b1_workspace_items WHERE id=?)")
      .run(Buffer.from("损坏"), source);
    const corrupt = await command("--session", session, "--apply", join(root, "missing-file"));
    expect(corrupt.code).toBe(2);
    expect(corrupt.output).toContain("missing-archive");
    expect(db.prepare("SELECT 1 FROM b1_store_access WHERE session=?").get(session)).toBeDefined();
  },
);

it("先核对远端绑定再停止和删除，错误数据源留下未完成记录，重跑不恢复工具权限",
  /** 旧服务完全由隔离环回协议替身提供，凭据既不出现在命令参数中也不写入日志。 */
  async (): Promise<void> => {
    db.prepare("UPDATE b1_host_sessions SET upstream='remote-id',active='chat-id' WHERE id=?").run(session);
    db.prepare("UPDATE b1_chat_runs SET status='waiting' WHERE session=?").run(session);
    const token = randomUUID(), file = join(root, "token");
    writeFileSync(file, token, { mode: 0o600 });
    let datasource = "wrong", gone = false, unavailable = true, unknown = true;
    const calls: string[] = [];
    const server = createServer(
      /** 验证真实请求路径、方法和令牌，保留可重试的错实例响应。 */
      (req: IncomingMessage, res: ServerResponse): void => {
        calls.push(req.method + " " + req.url);
        if (req.headers.authorization !== "Bearer " + token) { res.writeHead(401).end(); return; }
        if (unknown) { res.writeHead(404).end(); return; }
        if (req.method === "POST") { res.writeHead(409).end(); return; }
        if (req.method === "DELETE") gone = true;
        if (req.method !== "GET") { res.writeHead(204).end(); return; }
        if (gone) {
          res.writeHead(unavailable ? 503 : 404).end();
          unavailable = false;
          return;
        }
        res.end(JSON.stringify({ session: { id: "remote-id", datasource_id: datasource },
          chats: [{ id: "chat-id", session_id: "remote-id", status: "waiting" }] }));
      },
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("未取得隔离端口。");
      const args = ["--session", session, "--token-file", file, "--endpoint", "http://127.0.0.1:" + address.port];
      const absent = await command(...args, "--apply", join(root, "unknown"));
      expect(absent.code).toBe(2);
      expect(absent.output).toContain("snapshot-404");
      expect(calls.splice(0)).toEqual(["GET /api/sessions/remote-id/snapshot?limit=25"]);
      unknown = false;
      const first = join(root, "pending");
      const mismatch = await command(...args, "--apply", first);
      expect(mismatch.code).toBe(2);
      expect(calls).toEqual(["GET /api/sessions/remote-id/snapshot?limit=25"]);
      const journal = readFileSync(join(first, "journal.ndjson"), "utf8");
      expect(journal).toContain("remote-mismatch");
      expect(journal + mismatch.output).not.toContain(token);
      expect(db.prepare("SELECT 1 FROM b1_store_access WHERE session=?").get(session)).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM b1_map_access WHERE session=?").get(session)).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM b1_host_sessions WHERE id=?").get(session)).toBeDefined();
      datasource = "test-source";
      const lost = await command(...args, "--apply", join(root, "retry"));
      expect(lost.code).toBe(2);
      expect(lost.output).toContain("remote-not-confirmed");
      expect(calls.slice(1)).toEqual(["GET /api/sessions/remote-id/snapshot?limit=25",
        "POST /api/console/chat/stop?session_id=remote-id&chat_id=chat-id", "DELETE /api/sessions/remote-id",
        "GET /api/sessions/remote-id/snapshot?limit=1"]);
      expect(db.prepare("SELECT 1 FROM b1_retirement_pending WHERE session=?").get(session)).toBeDefined();
      const success = await command(...args, "--apply", join(root, "reconcile"));
      expect(success.code).toBe(0);
      expect(calls.slice(5)).toEqual(["GET /api/sessions/remote-id/snapshot?limit=25"]);
      expect(db.prepare("SELECT 1 FROM b1_retirement_pending WHERE session=?").get(session)).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM b1_host_sessions WHERE id=?").get(session)).toBeUndefined();
    } finally { server.close(); }
  }, 20000,
);
