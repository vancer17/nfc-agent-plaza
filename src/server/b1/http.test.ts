// @vitest-environment node
/** 从正式路由验证经营者私有诊断、无模型时本地计算以及门店公开数据边界。 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET,PATCH,DELETE } from "@/app/api/merchant/shops/[id]/diagnosis/route";
import { createShop, getShop } from "@/server/shops/store";
import type { B1View } from "@/domain/b1/diagnosis";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

const secret = "a".repeat(64);
const owner = createHash("sha256").update(secret).digest("hex");
const asOf = "2026-09-08T04:00:00.000Z";
let root:string, id:string;

beforeEach(() => {
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  root=mkdtempSync(path.join(tmpdir(),"b1-route-"));
  vi.stubEnv("SHOP_DATA_DIR",root);
  vi.stubEnv("ALIBABA_API_KEY","");
  id=createShop(owner,{name:"接口验收店",category:"restaurant"}).merchant.id;
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true});});

/** 带入指定门店和当前周期，复用真实同源检查。 */
function request(method:"GET"|"PATCH"|"DELETE",body?:unknown,token: string = secret): Request {
  const url = new URL("https://shop.example/api/merchant/shops/"+id+"/diagnosis");
  url.searchParams.set("period","week");
  url.searchParams.set("asOf",asOf);
  return new Request(url,{method,headers:{Cookie:"shop_manager="+token,Origin:url.origin},
    body:body===undefined?undefined:JSON.stringify(body)});
}
const ctx=()=>({params:Promise.resolve({id})});

it("范围外经营数据不能读写，Demo 新设备可填表、由 AVA 计算并刷新取回",
  /** 真实资料库中核对门店归属、保存和本地 AVA 计算。 */
  async (): Promise<void> => {
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await GET(request("GET",undefined,"b".repeat(64)),ctx())).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  expect((await GET(request("GET",undefined,""),ctx())).status).toBe(200);
  const base={period:"week",asOf,goal:"cash"};
  const input={kind:"cash",scope:"测试渠道",revision:0,estimated:true,current:[2200,100,20,900],previous:[2000,50,10,600]};
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await PATCH(request("PATCH",{...base,input},"b".repeat(64)),ctx())).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  const reply=await PATCH(request("PATCH",{...base,input}),ctx());
  expect(reply.status).toBe(200);
  const result=await reply.json() as B1View;
  expect(result.tables.cash.at(-1)).toMatchObject({current:1220,previous:1360});
  expect(result).not.toHaveProperty("answer");
  expect((await (await GET(request("GET"),ctx())).json() as B1View).inputs.cash?.revision).toBe(1);
  expect(JSON.stringify(getShop(id))).not.toContain("测试渠道");
});

it("一次性定位仅在当前回合返回，保存后经营者可删除",
  /** 临时位置不写入资料库，明确保存后可按版本移除。 */
  async (): Promise<void> => {
  const base={period:"week",asOf,goal:"location"};
  const input={kind:"location",label:"临时店址",latitude:31.2,longitude:121.4,save:false,revision:0};
  const preview=await PATCH(request("PATCH",{...base,input}),ctx());
  expect((await preview.json() as B1View).inputs.location?.label).toBe("临时店址");
  expect((await (await GET(request("GET"),ctx())).json() as B1View).inputs.location).toBeNull();
  await PATCH(request("PATCH",{...base,input:{...input,save:true}}),ctx());
  expect((await DELETE(request("DELETE",{kind:"location",revision:1}),ctx())).status).toBe(200);
  expect((await (await GET(request("GET"),ctx())).json() as B1View).inputs.location).toBeNull();
});


it("补录接口保存资料并计算表格，拒绝夹带对话指令",
  /** 保存路由不受理提问、追问及跳过，也不会发起模型调用。 */
  async (): Promise<void> => {
  const base={period:"week",asOf,goal:"staffing"};
  const input={kind:"staffing",scope:"午市",revision:0,estimated:false,previous:[100,20],current:[125,25]};
  expect((await PATCH(request("PATCH",base),ctx())).status).toBe(422);
  for (const instruction of [{ question: "请分析" }, { callId: "old" }, { skip: true }]) {
    expect((await PATCH(request("PATCH", { ...base, input, ...instruction }), ctx())).status).toBe(422);
  }
  expect((await (await GET(request("GET"), ctx())).json() as B1View).inputs.staffing).toBeNull();
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await PATCH(request("PATCH",{...base,input},"b".repeat(64)),ctx())).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  const reply=await PATCH(request("PATCH",{...base,input}),ctx());
  expect(reply.status).toBe(200);
  const result=await reply.json() as B1View;
  expect(result.inputs.staffing?.revision).toBe(1);
  expect(result.tables.staffing.at(-1)?.current).toBe(5);
  expect(result).not.toHaveProperty("answer");
});
