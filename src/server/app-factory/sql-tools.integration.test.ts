// @vitest-environment node
/**
 * 真实运行服务 + 隔离 Chromium 的无模型集成试验，仅接受专用的测试套接字。
 * 记录经过实际浏览器表单和网关写入，SQLite 读回核对后才能交付新草稿。
 */
import { expect, it, vi } from "vitest";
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
      second = await sqlTools({ ...ctx, current: draft.ref });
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
