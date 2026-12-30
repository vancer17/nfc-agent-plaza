// @vitest-environment node
/** 用真实商户会话、门店数据库和上传目录验证新旧应用分派、重放、过期与转属。 */
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/merchant/app-factory/projects/route";
import { register, logout } from "@/server/auth/accounts";
import { resolveMerchantContext } from "@/server/merchant-context";
import { createShop, withShopDb } from "@/server/shops/store";
import { templates } from "@/domain/app-factory/model";
import { claim, createApp, getApp, listApps, renew, type Scope } from "./repository";
import { claimProject, finishProject, getProject, operateProject, projectCatalog } from "./sql-repository";
import { takeUpload } from "./sql-uploads";
import { sqlDocument, sqlPath } from "./sql-html";

let directory: string, headers: Headers, scope: Scope, url: string;
beforeEach(/** 只有试点门店可搭建，不实际调用模型。 */ async () => {
  directory = await mkdtemp(join(tmpdir(), "sqlpage-shop-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  headers = new Headers({ host: "localhost", "x-plaza-local-peer": "1" });
  const user = await register(headers, { username: "factory", password: randomUUID(), displayName: "测试" });
  headers.set("cookie", "plaza_session=" + user.token);
  const { owner } = resolveMerchantContext(headers);
  const shopId = createShop(owner, { name: "试点门店", category: "other" }).merchant.id;
  scope = { owner, shopId };
  url = "http://localhost/api/merchant/app-factory/projects?shop=" + shopId;
  vi.stubEnv("FACTORY_SQL_SOCKET", join(directory, "sql.sock"));
  vi.stubEnv("FACTORY_SANDBOX_DIR", directory);
  vi.stubEnv("FACTORY_BROWSER_SOCKET", join(directory, "browser.sock"));
  vi.stubEnv("FACTORY_RESPONSES_API_KEY", randomUUID());
  vi.stubEnv("FACTORY_SQL_SHOPS", shopId);
});
afterEach(/** 不操作站点实际门店和运行目录。 */ async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

/** 通过 multipart 验证同一受理号重试的真实行为。 */
function create(requestId: string, file = false): Promise<Response> {
  const body = new FormData();
  body.set("prompt", "宠物体重趋势");
  body.set("requestId", requestId);
  if (file) body.append("file", new File(["记录时间和体重"], "规则.txt"));
  return POST(new Request(url, { method: "POST", headers, body }));
}

it("旧版不能领取本地项目，受理号重放不重复排队，停止后回收附件并拒绝迟到结果",
  /** 不在目录存附件正文。 */ async () => {
    const key = randomUUID();
    const first = await (await create(key, true)).json();
    expect(first.engine).toBe("sqlpage");
    expect((await (await create(key, true)).json()).id).toBe(first.id);
    expect(await readdir(join(directory, "factory-uploads"))).toEqual([first.task.id]);
    expect((await takeUpload(first.task.id)).documents).toEqual(["记录时间和体重"]);
    expect(JSON.stringify(getProject(scope, first.id))).not.toContain("记录时间和体重");
    expect(claim()).toBeNull();
    expect(listApps(scope.owner, null)).toHaveLength(0);
    expect(() => getApp(scope, first.id)).toThrow("找不到");
    const job = claimProject();
    if (!job) throw new Error("未领取任务");
    expect(claimProject()).toBeNull();
    expect(renew(job, "正在检查")).toBe(true);
    const stop = await POST(new Request(url + "&id=" + first.id, { method: "POST", headers: {
      cookie: headers.get("cookie") ?? "", "content-type": "application/json",
    }, body: JSON.stringify({ action: "stop", revision: first.revision }) }));
    expect(stop.status).toBe(200);
    expect(renew(job)).toBe(false);
    expect(finishProject(job)).toBe(false);
    expect(await readdir(join(directory, "factory-uploads"))).toHaveLength(0);
    const stopped = await stop.json();
    expect(() => operateProject(scope, first.id, stopped.revision, "retry")).toThrow("重新添加附件");
    const legacy = createApp(scope, templates.laundry, "", randomUUID());
    expect(claim()?.app.id).toBe(legacy.id);
    expect(projectCatalog(scope.owner, null, true)).toHaveLength(2);
    expect(projectCatalog(scope.owner, null, true)[0]).not.toHaveProperty("history");
  });

it("会话、门店、引擎和任务期限分别校验", /** 门店转属使旧应用不可见并释放执行槽。 */ async () => {
  const first = await (await create(randomUUID())).json();
  expect((await GET(new Request(url + "&id=" + first.id))).status).toBe(401);
  const other = createShop(scope.owner, { name: "分店", category: "other" }).merchant.id;
  expect((await GET(new Request(url.replace(scope.shopId, other) + "&id=" + first.id, { headers }))).status).toBe(404);
  headers.set("origin", "https://different.invalid");
  expect((await create(randomUUID())).status).toBe(403);
  headers.delete("origin");
  const job = claimProject();
  if (!job) throw new Error("未领取任务");
  withShopDb(/** 模拟掉电。 */ db => db.prepare("UPDATE factory_apps SET lease_until=0 WHERE id=?").run(first.id));
  expect(finishProject(job)).toBe(false);
  expect(claimProject()).toBeNull();
  const failed = getProject(scope, first.id);
  expect(failed.data.task?.error).toContain("中断");
  operateProject(scope, first.id, failed.revision, "retry");
  const next = claimProject();
  if (!next) throw new Error("未领取重试");
  withShopDb(/** 改变测试店营业归属。 */ db => db.prepare("UPDATE shops SET owner='another' WHERE id=?").run(scope.shopId));
  expect(renew(next)).toBe(false);
  expect(finishProject(next)).toBe(false);
  expect(projectCatalog(scope.owner, null, true)).toEqual([]);
  logout(headers);
  expect((await create(randomUUID())).status).toBe(401);
});

it("只返回本项目的无脚本页面，链接、重定向、按钮和提交不得跳出网关",
  /** URL 检查只接受项目内单层页面。 */ () => {
    for (const path of ["/admin/accounts", "//public.invalid", "https://outside.invalid", "..", "./../app", "/%2e%2e/foo"]) {
      expect(sqlPath(path, "/index.sql")).toBeNull();
    }
    const body = sqlDocument('<script>bad</script><img src="//x"><a href="/list.sql?q=1">查询</a>' +
      '<form method="post" action="save.sql"><button formaction="/logout" onclick="bad()">保存</button></form>',
      "/index.sql", "/prefix", "sample");
    expect(body).toContain('href="/prefix/list.sql?q=1"');
    expect(body).toContain('action="/prefix/save.sql"');
    expect(body).toContain('name="_factory" value="sample"');
    expect(body).not.toMatch(/script|logout|onclick|img src/);
    expect(() => sqlDocument('<form action="//other.invalid"></form>', "/index.sql", "", "")).toThrow("表单地址");
  });

it("只把操作列中的应用内完整路径呈现为可点击入口",
  /** 与 SQLPage 实际表格编码一致，普通业务文字和站外链接均不转成操作。 */ () => {
    const table = '<table><tr><th>\'/edit.sql?id=\' || id</th></tr><tr>' +
      '<td class="align-middle _col_取消">/cancel.sql?id&#x3D;12&amp;q=2</td>' +
      '<td class="_col_\'/edit.sql?id=\'_||_id">/edit.sql?id=12</td>' +
      '<td class="_col_action">/view.sql?id=3</td>' +
      '<td class="_col_备注">/cancel.sql?id=12</td><td class="_col_详情">//outside.invalid/x.sql</td>' +
      '<td class="_col_查看">/other/secret.sql</td><td class="_col_操作">前缀 /foo.sql</td></tr></table>';
    const body = sqlDocument(table, "/index.sql", "/project", "");
    expect(body).toContain("<th>操作</th>");
    expect(body).toContain('<a href="/project/cancel.sql?id=12&amp;q=2">取消</a>');
    expect(body).toContain('<a href="/project/edit.sql?id=12">打开</a>');
    expect(body).toContain('<a href="/project/view.sql?id=3">打开</a>');
    expect(body.match(/<a href=/g)).toHaveLength(3);
    expect(body).toContain('class="_col_备注">/cancel.sql?id=12</td>');
  });
