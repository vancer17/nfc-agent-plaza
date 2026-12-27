// @vitest-environment node
import {createHash} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import ExcelJS from "exceljs";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {GET} from "@/app/api/merchant/shops/[id]/diagnosis/chat/reviews/route";
import type {ReviewPage} from "@/domain/b1/reviews";
import {createShop,withShopDb} from "@/server/shops/store";
import {createThread} from "./host-chat-store";
import {prepareReviewEvidence,removeReviewEvidence} from "./reviews";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

const token="6".repeat(64),owner=createHash("sha256").update(token).digest("hex");
const shopName="样例餐厅一店";
let dir:string,shop:string,session:string;
const scope=()=>({owner,shop,session,shopName});
const thread=()=>createThread({owner,shop,datasource:"review-test",period:"week"},"isolated").id;
const csv=(lines:string[])=>new File(["\uFEFF"+lines.join("\r\n")],"样例评价.csv",{type:"text/csv"});

beforeEach(()=>{
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  dir=mkdtempSync(join(tmpdir(),"b1-review-test-"));
  vi.stubEnv("SHOP_DATA_DIR",dir);
  shop=createShop(owner,{name:shopName,category:"restaurant"}).merchant.id;
  vi.stubEnv("B1_HOST_SHOP_ID",shop);
  vi.stubEnv("B1_HOST_DATASOURCE_ID","review-test");
  session=thread();
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});});

function get(path:string,query:Record<string,string>={},credential=token) {
  const url=new URL(path,"https://store.test");
  for(const [name,value] of Object.entries(query)) url.searchParams.set(name,value);
  return GET(new Request(url,{headers:{Cookie:"shop_manager="+credential}}),{params:Promise.resolve({id:shop})});
}
async function page(url:string,query?:Record<string,string>) {
  const response=await get(url,query);
  expect(response.status).toBe(200);
  return await response.json() as ReviewPage;
}

it("分离平台和店内样本，保留冲突叙述，过滤其他店和草稿，去重后可复核引用和逐字原文",async()=>{
  const {evidence,csv:normalized,note}=await prepareReviewEvidence(csv([
    "来源,门店名称,评价ID,评价日期,评分,评价内容,状态,手机号",
    "抖音,样例餐厅一店,0000180000000000002,2026/12/01,4.5,入口难找但停车方便,已发表,13000000000",
    "抖音,样例餐厅一店,0000180000000000002,2026-12-01,,入口难找但停车方便,已发表,",
    "大众点评,样例餐厅一店,0000180000000000002,2026-12-01T18:05:00Z,2,停车不方便但入口很明显,已发表,",
    "店内回访,样例餐厅一店,,日期未知,,停车并不难,已发表,",
    "店内回访,样例餐厅一店,,日期未知,,停车并不难,已发表,",
    "抖音,样例餐厅一店,01800000000000002,2026-12-03,3,,已发表,",
    "抖音,样例餐厅二店,321,2026-12-03,1,仅属二店,已发表,",
    "抖音,,322,2026-12-03,1,没有门店标记,已发表,",
    "抖音,样例餐厅一店,323,2026-12-03,1,尚未发布,草稿,",
    "抖音,样例餐厅一店,324,2026-12-03,9,,已发表,",
  ]),scope());
  expect(evidence).toMatchObject({kind:"reviews",total:5,written:4,dated:3,start:"2026-12-01",end:"2026-12-03",
    duplicates:1,otherStore:2,omitted:1,draft:1,anonymousRows:2,namedStore:true});
  expect(normalized).not.toMatch(/手机号|13000000000|仅属二店|尚未发布|没有门店标记|0000180000000000002/);
  expect(note).toContain("评价引用");
  const all=await page(evidence.url);
  expect(new Set(all.rows.map(row=>row.ref)).size).toBe(5);
  expect(all.rows[0]).toMatchObject({channel:"平台评价",text:"入口难找但停车方便",stars:4.5});
  expect(all.rows[1]).toMatchObject({date:"2026-12-02",hasPlatformId:true});
  expect(all.rows[2]).toMatchObject({source:"店内回访",channel:"店内反馈",date:null,hasPlatformId:false});
  expect(all.rows[0].ref).not.toBe(all.rows[1].ref);
  expect(all.rows[4]).toMatchObject({text:"",stars:3});
  expect((await page(evidence.url,{q:all.rows[0].ref.toUpperCase()})).rows).toEqual([all.rows[0]]);
  expect((await page(evidence.url,{q:"停车并不难",source:"店内回访"})).total).toBe(2);
  expect((await page(evidence.url,{q:"%"})).total).toBe(0);
  expect((await page(evidence.url,{from:"2026-12-02",to:"2026-12-03"})).total).toBe(2);
  expect((await get(evidence.url,{to:"2026-02-30"})).status).toBe(422);
});

it("Demo 跨设备可读取原会话资料，另一个会话无法删除，删除原会话会清理所有行",async()=>{
  const {evidence}=await prepareReviewEvidence(csv(["内容,星级","等位太久,2"]),scope());
  const other=thread();
  expect((await get(evidence.url,{},"7".repeat(64))).status).toBe(200);
  expect((await get(evidence.url,{sessionId:other})).status).toBe(404);
  expect((await get(evidence.url,{},"")).status).toBe(200);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await get(evidence.url)).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  removeReviewEvidence({...scope(),session:other},evidence.datasetId);
  expect((await get(evidence.url)).headers.get("cache-control")).toBe("private, no-store");
  withShopDb(db=>{
    db.prepare("DELETE FROM b1_history_meta WHERE session=?").run(session);
    db.prepare("DELETE FROM b1_host_sessions WHERE id=?").run(session);
    expect(db.prepare("SELECT COUNT(*) n FROM b1_review_files").get()?.n).toBe(0);
    expect(db.prepare("SELECT COUNT(*) n FROM b1_review_rows").get()?.n).toBe(0);
  });
  expect((await get(evidence.url)).status).toBe(404);
});

it("逐条 Excel 星级可以独立导入；汇总星级、编号冲突和多店混合不能充当本店样本",async()=>{
  const workbook=new ExcelJS.Workbook();
  workbook.addWorksheet("评价").addRows([["平台","评价ID","评分"],["美团","00009",4],["美团","9",5]]);
  const data=await workbook.xlsx.writeBuffer();
  const {evidence}=await prepareReviewEvidence(new File([new Uint8Array(data)],"星级.xlsx"),scope());
  expect(evidence).toMatchObject({total:2,written:0,dated:0,anonymousRows:0,namedStore:false});
  expect((await page(evidence.url)).rows.map(row=>row.stars)).toEqual([4,5]);
  removeReviewEvidence(scope(),evidence.datasetId);
  expect((await get(evidence.url)).status).toBe(404);
  await expect(prepareReviewEvidence(csv(["综合评分,评价人数","4.9,1200"]),scope())).rejects.toThrow("逐条评价");
  await expect(prepareReviewEvidence(csv(["评分,评价人数","4.9,1200"]),scope())).rejects.toThrow("汇总指标");
  await expect(prepareReviewEvidence(csv(["评价ID,评价内容,来源","1,首次,美团","1,改写,美团"]),scope())).rejects.toThrow("资料冲突");
  await expect(prepareReviewEvidence(csv(["门店编号,评价内容,来源","A1,内容一,美团","A2,内容二,美团"]),scope())).rejects.toThrow("多个平台门店");
  await expect(prepareReviewEvidence(csv(["门店名称,评价内容","仅属二店,内容"]),scope())).rejects.toThrow("没有可归属");
});

it("原文分页维持导入顺序，筛选后仅返回命中的引用",async()=>{
  const {evidence}=await prepareReviewEvidence(csv(["评价内容",...Array.from({length:15},(_,i)=>"意见编号"+(100+i))]),scope());
  const first=await page(evidence.url),second=await page(evidence.url,{page:"2"});
  expect(first.total).toBe(15);expect(first.rows).toHaveLength(12);
  expect(second.rows.map(row=>row.text)).toEqual(["意见编号112","意见编号113","意见编号114"]);
  expect((await page(evidence.url,{q:"113"})).rows[0].ref).toBe(second.rows[1].ref);
});
