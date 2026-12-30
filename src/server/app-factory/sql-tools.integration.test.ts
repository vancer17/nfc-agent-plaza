// @vitest-environment node
/**
 * 真实运行服务、隔离 Chromium 和本地合成模型集成试验，仅接受专用的测试套接字。
 * 记录经过实际浏览器表单和网关写入，SQLite 读回核对后才能交付新草稿。
 */
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import { respond } from "../../test/b1-responses";
import { generateSql } from "./sql-agent";
import { createSqlRuntime } from "./sql-runtime";
import { sqlTools, type TrialContext } from "./sql-tools";

const socket = process.env.FACTORY_TEST_SQL_SOCKET;
const browser = process.env.FACTORY_TEST_BROWSER_SOCKET;

it.skipIf(!socket || !browser)("修改代码会撤销既有检查，新增项目隔离试跑与试用，续改保持试用记录且不向模型披露",
  /** 使用两个独立草稿与每次改写的试验副本验证从编程工具到目录交付的边界。 */
  async (): Promise<void> => {
    if (!socket || !browser) throw new Error("缺少独立的工厂测试服务。");
    vi.stubEnv("FACTORY_BROWSER_SOCKET", browser);
    const runtime = createSqlRuntime(socket), signal = AbortSignal.timeout(75000);
    const ctx: TrialContext = {
      runtime, signal,
      /** 每次对外操作复查中断状态。 */
      authorize(): void { signal.throwIfAborted(); },
      /** 测试不依赖界面文案。 */
      progress(): void {},
    };
    const migration = { path: "sqlpage/migrations/001_init.sql", sql: "CREATE TABLE notes (title TEXT UNIQUE);" };
    const home = { path: "index.sql", sql: `SELECT 'form' AS component, '登记' AS title, '保存' AS validate, '/save.sql' AS action, 'post' AS method;
      SELECT 'title' AS name, '标题' AS label, TRUE AS required;
      SELECT 'table' AS component; SELECT title AS 内容 FROM notes;` };
    const write = { path: "save.sql", sql: "INSERT INTO notes(title) VALUES (:title); SELECT 'redirect' AS component, '/index.sql' AS link;" };
    const form = { path: "/index.sql", form: 1, fields: [{ name: "title", value: "虚构试跑" }] };
    const finish = { title: "日志", summary: "可写日志" };
    const refs: string[] = [];
    const first = await sqlTools(ctx);
    let second: Awaited<ReturnType<typeof sqlTools>> | undefined;
    try {
      const call = first.call;
      const unreachable = { ...home, sql: "SELECT 'title' AS component, '工作台' AS contents; " +
        "SELECT 'button' AS component, '登记' AS title, '/new.sql' AS link;" };
      const hidden = { ...home, path: "new.sql" };
      expect((await call("empty", "write_project", { files: [unreachable, hidden, write, migration] })).success).toBe(true);
      expect((await call("direct", "browser", { ...form, path: "/new.sql" })).success).toBe(true);
      expect((await call("verify", "read_sample", { table: "notes" })).success).toBe(true);
      expect((await call("no-entry", "finish_project", finish)).text).toContain("空库首页没有表单或链接");
      const contradictory = { ...write, sql: "INSERT INTO notes(title) VALUES (:title); " +
        "SELECT 'alert' AS component, '余额不足' AS title; SELECT 'alert' AS component, '保存成功' AS title;" };
      expect((await call("bad", "write_project", { files: [home, contradictory, migration] })).success).toBe(true);
      expect((await call("fault", "browser", form)).text).toContain("互斥");
      expect((await call("blocked", "finish_project", finish)).success).toBe(false);
      expect((await call("a", "write_project", { files: [home, write, migration] })).success).toBe(true);
      expect((await call("b", "finish_project", finish)).success).toBe(false);
      expect((await call("c", "browser", { ...form, fields: [] })).success).toBe(false);
      expect((await call("d", "browser", form)).text).toContain("虚构试跑");
      expect((await call("e", "read_sample", { table: "notes" })).text).toContain("虚构试跑");
      expect((await call("f", "write_project", { files: [{ ...home, sql: home.sql.replace("标题", "名称") }] })).success).toBe(true);
      expect((await call("g", "finish_project", finish)).success).toBe(false);
      expect((await call("h", "browser", form)).success).toBe(true);
      expect((await call("i", "read_sample", { table: "notes" })).success).toBe(true);
      expect((await call("j", "finish_project", finish)).success).toBe(true);
      const draft = await first.result();
      refs.push(draft.ref);
      expect(await runtime.inspect(draft.ref, "notes")).toEqual([]);
      await runtime.request(draft.ref, { path: "/save.sql", method: "POST", body: "title=private" });
      second = await sqlTools({ ...ctx, current: draft.ref, attempt: { [migration.path]: "DROP TABLE notes;" } });
      const next = second.call;
      expect((await next("k", "write_project", { files: [{ ...migration, sql: "DROP TABLE notes;" }] })).success).toBe(false);
      const addition = { path: "sqlpage/migrations/002_note.sql", sql: "ALTER TABLE notes ADD COLUMN extra TEXT;" };
      expect((await next("l", "write_project", { files: [addition] })).text).not.toContain("private");
      expect((await next("m", "browser", form)).success).toBe(true);
      expect((await next("n", "read_sample", { table: "notes" })).text).not.toContain("private");
      expect((await next("o", "finish_project", finish)).success).toBe(true);
      const changed = await second.result();
      refs.push(changed.ref);
      expect(await runtime.inspect(changed.ref, "notes")).toEqual([{ title: "private", extra: null }]);
      expect(await runtime.inspect(draft.ref, "notes")).toEqual([{ title: "private" }]);
    } finally {
      await first.dispose();
      await second?.dispose();
      for (const ref of refs) await runtime.drop(ref);
      vi.unstubAllEnvs();
    }
  }, 85000,
);

const binary = process.env.B1_CODEX_BINARY;
it.skipIf(!socket || !browser || !binary)("原生编程线程按包反馈剩余预算，交付成功立即释放模型，首页坏链接不得交付",
  /** 使用固定程序和真实副本触发一次首页修复，确保最后一条工具回执不需要额外的模型续答。 */
  async (): Promise<void> => {
    if (!socket || !browser || !binary) throw new Error("缺少独立的工厂测试服务。");
    const runtime = createSqlRuntime(socket);
    const index = {
      path: "index.sql",
      sql: "SELECT 'button' AS component; SELECT '详单' AS title, '/details.sql' AS link;",
    };
    const details = {
      path: "details.sql",
      sql: "SELECT 'text' AS component, '门店明细' AS contents;",
    };
    const finish = { title: "明细", summary: "展示门店明细" };
    const steps = [
      { name: "write_project", input: { files: [index] } },
      { name: "finish_project", input: finish },
      { name: "write_project", input: { files: [details] } },
      { name: "finish_project", input: finish },
    ];
    const bodies: string[] = [];
    const provider = createServer(
      /** 只接收合成的测试提示和工具结果，不连接任何实际模型。 */
      async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        let body = "";
        req.setEncoding("utf8");
        for await (const part of req) body += part;
        const step = steps[bodies.length];
        bodies.push(body);
        if (!step) { res.writeHead(400).end(); return; }
        respond(res, true, step.name, step.input, "", "check-" + bodies.length);
      },
    );
    try {
      await once(provider.listen(0, "127.0.0.1"), "listening");
      const address = provider.address();
      if (!address || typeof address === "string") throw new Error("测试模型未启动");
      vi.stubEnv("FACTORY_BROWSER_SOCKET", browser);
      vi.stubEnv("FACTORY_SANDBOX_DIR", undefined);
      vi.stubEnv("FACTORY_CODEX_BINARY", binary);
      vi.stubEnv("FACTORY_RESPONSES_URL", "http://127.0.0.1:" + address.port);
      vi.stubEnv("FACTORY_RESPONSES_API_KEY", "fixture-only");
      const candidate = await generateSql({
        runtime, signal: AbortSignal.timeout(45000), prompt: "门店明细",
        /** 仅在本机的临时试验目录授权。 */
        authorize(): void {},
        /** 试验检查工具调用和最终交付，不依赖进度文案。 */
        progress(): void {},
      });
      try {
        expect(candidate.title).toBe(finish.title);
        expect(bodies).toHaveLength(4);
        expect(bodies[1]).toContain("剩余 29 次");
        expect(bodies[2]).toContain("没有对应页面");
      } finally { await runtime.drop(candidate.ref); }
    } finally {
      vi.unstubAllEnvs();
      provider.closeAllConnections();
      await provider[Symbol.asyncDispose]();
    }
  }, 55000,
);
