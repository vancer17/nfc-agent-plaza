// @vitest-environment node
/** 通过真实登录、门店仓储和路由检验访问控制，不依赖外部工厂实例。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/merchant/app-factory/route";
import { templates } from "@/domain/app-factory/model";
import { register, logout } from "@/server/auth/accounts";
import { resolveMerchantContext } from "@/server/merchant-context";
import { createShop } from "@/server/shops/store";

it("按工作台会话验证单店、只读目录、创建幂等和退出后的访问权限",
  /** 测试不启动执行进程，不会把任务或数据发给外部服务。 */
  async (): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), "factory-http-"));
    vi.stubEnv("SHOP_DATA_DIR", dir);
    vi.stubEnv("FACTORY_BASEROW_URL", "http://127.0.0.1:1");
    vi.stubEnv("FACTORY_BASEROW_DATABASE_ID", "1");
    vi.stubEnv("FACTORY_BASEROW_EMAIL", "factory@example.org");
    vi.stubEnv("FACTORY_BASEROW_PASSWORD", randomUUID());
    vi.stubEnv("FACTORY_BASEROW_MCP_KEY", randomUUID());
    try {
      const host = "http://localhost/api/merchant/app-factory?";
      const headers = new Headers({ host: "localhost", "x-plaza-local-peer": "1", "Content-Type": "application/json" });
      const user = await register(headers, { username: "merchant-a", password: randomUUID(), displayName: "经营者" });
      const other = await register(headers, { username: "merchant-b", password: randomUUID(), displayName: "其他经营者" });
      headers.set("cookie", "plaza_session=" + user.token);
      const owner = resolveMerchantContext(headers).owner;
      const one = createShop(owner, { name: "洗衣店", category: "other" }).merchant.id;
      const two = createShop(owner, { name: "分店", category: "other" }).merchant.id;
      const create = { action: "create", spec: templates.laundry, prompt: "收衣单", requestId: randomUUID() };
      /** 走与工作台一致的 POST 编解码入口。 */
      function submit(query: string, data: object): Promise<Response> {
        return POST(new Request(host + query, { method: "POST", headers, body: JSON.stringify(data) }));
      }
      expect((await GET(new Request(host + "scope=all"))).status).toBe(401);
      expect((await submit("scope=all", create)).status).toBe(403);
      const query = "shop=" + one;
      expect((await submit(query + "&shop=" + two, create)).status).toBe(400);
      headers.set("origin", "https://untrusted.invalid");
      expect((await submit(query, create)).status).toBe(403);
      headers.delete("origin");
      expect((await submit(query, { ...create, owner: "other" })).status).toBe(400);
      const result = await submit(query, create);
      expect(result.status).toBe(200);
      const app = await result.json();
      expect((await (await submit(query, create)).json()).id).toBe(app.id);
      const path = host + query + "&id=" + app.id;
      expect((await GET(new Request(host + "shop=" + two + "&id=" + app.id, { headers }))).status).toBe(404);
      expect((await GET(new Request(path + "&space=live&page=1", { headers }))).status).toBe(403);
      expect((await GET(new Request(path, { headers: { cookie: "plaza_session=" + other.token } }))).status).toBe(403);
      expect((await GET(new Request(host + "scope=all&id=" + app.id, { headers }))).status).toBe(403);
      const apps = await (await GET(new Request(host + "scope=all", { headers }))).json();
      expect(apps).toHaveLength(1);
      expect(apps[0]).not.toHaveProperty("production");
      expect(apps[0]).not.toHaveProperty("history");
      expect(apps[0]).not.toHaveProperty("spec");
      // 在读取正文的异步边界注销，旧会话不能借助迟到的正文再受理一个任务。
      const late = submit(query, { ...create, requestId: randomUUID() });
      logout(headers);
      expect((await late).status).toBe(401);
      expect((await GET(new Request(path, { headers }))).status).toBe(401);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
