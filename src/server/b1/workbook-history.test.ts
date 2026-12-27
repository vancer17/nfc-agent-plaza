// @vitest-environment node
/** 验证工作表分析从公开入口归属当前门店：一次查询、可回看结果、重复提交以及旧调用。 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/merchant/shops/[id]/diagnosis/workbook/route";
import { GET } from "@/app/api/merchant/shops/[id]/diagnosis/chat/history/route";
import { createShop } from "@/server/shops/store";
import { analyzeUploadedRows } from "./ava";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

vi.mock("./ava", () => ({ analyzeUploadedRows: vi.fn() }));
const cookie = "b".repeat(64), outsider = "a".repeat(64);
const owner = createHash("sha256").update(cookie).digest("hex");
const report = {summary:null,columns:["合计"],rows:[[17]],inputRows:2,partial:false,query:"SELECT SUM(实收) AS 合计 FROM data"};
const asOf = "2026-04-10T00:00:00.000Z";
let directory: string, shop: string;

beforeEach(() => {
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  directory = mkdtempSync(join(tmpdir(), "b1-workbook-history-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  shop = createShop(owner, {name:"单表测试店", category:"restaurant"}).merchant.id;
  vi.mocked(analyzeUploadedRows).mockReset().mockResolvedValue(report);
});
afterEach(() => {vi.unstubAllEnvs(); rmSync(directory, {recursive:true,force:true});});

function submit(requestId?:string) {
  const form = new FormData();
  form.set("file", new File(["实收,备注\n17,仅供计算的原列\n0,未售"], "渠道.csv", {type:"text/csv"}));
  form.set("question", "两行实收合计多少？");
  if (requestId) {
    form.set("history","1"); form.set("requestId",requestId);
    form.set("asOf",asOf); form.set("period","lastWeek");
  }
  return POST(new Request("https://test.example/api/merchant/shops/"+shop+"/diagnosis/workbook", {
    method:"POST",headers:{Cookie:"shop_manager="+cookie,Origin:"https://test.example"},body:form,
  }), {params:Promise.resolve({id:shop})});
}
function read(target = shop, id?:string, as = cookie) {
  return GET(new Request("https://test.example/api/merchant/shops/"+target+"/diagnosis/chat/history"+(id?"?sessionId="+id:""),
    {headers:{Cookie:"shop_manager="+as}}), {params:Promise.resolve({id:target})});
}
it("独立保存已交付的结果和文件名；重试或重新打开不会再分析，也不会跨店取得", async () => {
  const id = randomUUID();
  const first = await submit(id);
  expect(first.status).toBe(200);
  const {session} = await first.json();
  expect(session).toMatchObject({kind:"workbook",period:"lastWeek",asOf,workbook:{fileName:"渠道.csv",question:"两行实收合计多少？",report}});
  const next = await submit(id);
  expect(await next.json()).toMatchObject({session:{id:session.id}});
  expect(await (await read()).json()).toMatchObject({sessions:[{id:session.id,kind:"workbook"}]});
  const detail = await (await read(shop,session.id)).json();
  expect(detail.session.workbook.report).toEqual(report);
  expect(JSON.stringify(detail)).not.toContain("仅供计算的原列");
  expect(vi.mocked(analyzeUploadedRows)).toHaveBeenCalledTimes(1);
  const secondShop = createShop(owner,{name:"同一经营者的另一家店",category:"restaurant"}).merchant.id;
  expect((await read(secondShop,session.id)).status).toBe(404);
  expect((await read(shop,session.id,outsider)).status).toBe(200);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await read(shop,session.id)).status).toBe(404);
});
it("旧版单表调用仍只返回一次性报表，错误的提交编号在模型调用前被拒绝", async () => {
  expect(await (await submit()).json()).toEqual(report);
  expect((await submit("not-a-valid-id")).status).toBe(422);
  expect(await (await read()).json()).toMatchObject({sessions:[]});
  expect(vi.mocked(analyzeUploadedRows)).toHaveBeenCalledTimes(1);
});
