// @vitest-environment node
/** 仅对专用试验套接字运行。用真实工作台账号、网关、SQLite 及无模型发布流程验证旧页失效与升级保数。 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/merchant/app-factory/run/[shop]/[id]/[space]/[page]/route";
import { register, logout } from "@/server/auth/accounts";
import { resolveMerchantContext } from "@/server/merchant-context";
import { createShop } from "@/server/shops/store";
import { createSqlRuntime } from "./sql-runtime";
import { claimProject, finishProject, getProject, operateProject, present, submitProject } from "./sql-repository";
import { advanceProject } from "./sql-worker";

const socket = process.env.FACTORY_TEST_SQL_SOCKET;
it.skipIf(!socket)("发布只带代码，编辑过程中照常接单，更新保数，旧页、停用、重放和退出都禁止写入",
  /** 先在空正式库登记，再生成第二稿，确认更新前补一单，读回不得丢失。 */
  async () => {
    if (!socket) throw new Error("缺少独立测试套接字");
    const directory = await mkdtemp(join(tmpdir(), "factory-release-"));
    vi.stubEnv("SHOP_DATA_DIR", directory);
    vi.stubEnv("FACTORY_SQL_SOCKET", socket);
    vi.stubEnv("FACTORY_RESPONSES_API_KEY", undefined);
    try {
      const host = "http://localhost";
      const headers = new Headers({ host: "localhost", origin: host, "x-plaza-local-peer": "1" });
      const user = await register(headers, { username: "owner", password: randomUUID(), displayName: "经营者" });
      headers.set("cookie", "plaza_session=" + user.token);
      const { owner } = resolveMerchantContext(headers);
      const scope = { owner, shopId: createShop(owner, { name: "试用", category: "other" }).merchant.id };
      const id = submitProject(scope, { requestId: randomUUID(), taskId: randomUUID(),
        turn: { role: "user", text: "登记", files: [] } }).id;
      const runtime = createSqlRuntime(socket);
      const files = {
        "sqlpage/migrations/001_init.sql": "CREATE TABLE orders(name TEXT NOT NULL);",
        "index.sql": `SELECT 'form' AS component, '/save.sql' AS action, 'post' AS method, '保存' AS validate;
          SELECT 'name' AS name, '名称' AS label; SELECT 'table' AS component; SELECT name AS 名称 FROM orders;`,
        "save.sql": "INSERT INTO orders(name) VALUES(:name); SELECT 'redirect' AS component, '/' AS link;",
      };
      /** 提交手写测试项目，不模拟运行服务。 */
      async function accept(second = false): Promise<void> {
        const job = claimProject();
        if (!job) throw new Error("未领取生成任务");
        const result = await runtime.build(second ? {
          files: { ...files, "sqlpage/migrations/002_more.sql": "ALTER TABLE orders ADD COLUMN extra TEXT;" },
          base: job.app.data.draft?.ref,
        } : { files, seed: "INSERT INTO orders(name) VALUES('试用记录');" });
        job.app.data.draft = { ...result, title: "订单", summary: "登记", checks: ["演示"] };
        expect(finishProject(job)).toBe(true);
      }
      /** 受限 iframe 网关原生 URL。 */
      function visit(space = "live", token?: string, name = "未授权"): Promise<Response> {
        const page = token ? "save.sql" : "index.sql";
        const path = "/api/merchant/app-factory/run/" + scope.shopId + "/" + id + "/" + space + "/" + page;
        const request = new Request(host + path, { headers, method: token ? "POST" : "GET",
          body: token ? new URLSearchParams({ _factory: token, name }) : undefined });
        return (token ? POST : GET)(request, { params: Promise.resolve({ shop: scope.shopId, id, space, page }) });
      }
      /** 每次读取均重新绑定本次表单与当前会话。 */
      async function read(space = "live"): Promise<{ token: string; html: string }> {
        const response = await visit(space);
        expect(response.status).toBe(200);
        const html = await response.text(), token = /name="_factory" value="([^"]+)"/.exec(html)?.[1];
        if (!token) throw new Error("缺少表单令牌");
        expect(html).toContain("/" + id + "/" + space + "/save.sql");
        expect(html).not.toContain("<script");
        return { token, html };
      }
      /** 正式启用不依赖模型。 */
      async function publish(): Promise<void> {
        operateProject(scope, id, getProject(scope, id).revision, "publish");
        expect(await advanceProject()).toBe(true);
        expect(getProject(scope, id).data.task).toBeNull();
      }
      await accept();
      const draft = await read("draft");
      expect(draft.html).toContain("试用记录");
      expect((await visit()).status).toBe(404);
      await publish();
      const first = await read();
      expect(first.html).not.toContain("试用记录");
      expect((await visit("live", draft.token)).status).toBe(409);
      const saved = await visit("live", first.token, "甲单");
      expect(saved.status).toBe(303);
      expect(saved.headers.get("location")).toContain("/live/index.sql");
      expect((await visit("live", first.token)).status).toBe(409);
      const edit = present(getProject(scope, id));
      submitProject(scope, { id, revision: edit.revision, requestId: randomUUID(), taskId: randomUUID(),
        turn: { role: "user", text: "加一个字段", files: [] } });
      expect((await visit("live", (await read()).token, "乙单")).status).toBe(303);
      await accept(true);
      const stale = await read();
      await publish();
      expect((await visit("live", stale.token)).status).toBe(409);
      const current = await read();
      expect(current.html).toContain("甲单");
      expect(current.html).toContain("乙单");
      expect(current.html).not.toContain("未授权");
      expect((await read("draft")).html).not.toContain("乙单");
      operateProject(scope, id, getProject(scope, id).revision, "pause");
      expect((await visit("live", current.token)).status).toBe(404);
      await publish();
      expect((await read()).html).toContain("乙单");
      logout(headers);
      expect((await visit()).status).toBe(401);
    } finally { vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); }
  }, 45_000);
