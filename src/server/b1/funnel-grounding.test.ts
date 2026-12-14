/** 真实 B1 报告路径的可离线回归：模拟模型选择 ID，不模拟事实计算和报告校验。 */
import { afterEach, expect, it, vi } from "vitest";
import type { B1View, B1Request } from "@/domain/b1/diagnosis";
import { diagnosisWindows } from "@/domain/b1/evidence";
import type { A1Funnel, FunnelPeriod } from "@/domain/a1/task";
import { generateB1Answer } from "./generate";

const { respond } = vi.hoisted(() => ({respond:vi.fn()}));
vi.mock("ai", async original => ({...await original<typeof import("ai")>(),generateText:respond}));
vi.mock("./private-inputs", () => ({ reserveB1Generation:()=>true }));
vi.mock("@/config/server-env", () => ({getA1ServerConfig:()=>({apiKey:"offline",model:"test",timeoutMs:2000})}));

const asOf = "2026-12-08T04:00:00.000Z";
const scope = {shop:"shop-a",period:"week",asOf,funnel:"a1"};
const href = "/merchant/touchpoints?" + new URLSearchParams(scope).toString();
const req:B1Request={period:"week",asOf,goal:"overview",question:"评价在哪一步进展较慢？"};
const partial:FunnelPeriod={coverage:"partial",started:5,completed:2,pending:2,idle:1,rate:40,lastSteps:{draft:1},sources:{point:5}};
const empty:FunnelPeriod={coverage:"none",started:0,completed:0,pending:0,idle:0,rate:null,lastSteps:{},sources:{}};
function makeView(current:FunnelPeriod=partial):B1View {
  const funnel:A1Funnel={since:"2026-12-08T01:00:00.000Z",idleMinutes:30,current,previous:empty,href};
  return {evidence:{shopId:scope.shop,period:"week",asOf,...diagnosisWindows("week",new Date(asOf)),facts:[],coverage:[],funnel},
    inputs:{staffing:null,cash:null,location:null},tables:{staffing:[],cash:[]},answer:null};
}
function modelSelect(id:string,suggestion="核对草稿环节是否需要更清晰的提示。") {
  respond.mockResolvedValue({toolCalls:[{toolName:"reportFinding",toolCallId:"offline",input:{evidenceId:id,suggestion,supportingIds:[]}}]});
}
afterEach(()=>respond.mockReset());

it("报告精确绑定真实最后步骤、本店截止窗口和当前观察阈值，原始操作与身份不进入模型",async()=>{
  modelSelect("a1-task-last-draft");
  const result=await generateB1Answer(makeView(),req);
  if (result.kind !== "report") throw Error("缺少诊断");
  const sent=JSON.parse(respond.mock.calls[0][0].messages[0].content);
  expect(sent.records.map((x:{id:string})=>x.id)).toContain("a1-task-completion");
  expect(sent.records.find((x:{id:string})=>x.id==="a1-task-completion").observation).toContain("完成率为 40%");
  expect(result.text).toContain("本期已覆盖时段内有 1 次");
  expect(result.text).toContain("至少 30 分钟");
  expect(result.reason).toContain("无法确定");
  const dest=new URL(result.action!.href,"https://store.example");
  expect(Object.fromEntries(dest.searchParams)).toEqual({...scope,stage:"draft"});
  expect(result.evidenceIds).toEqual(["a1-task-last-draft"]);
});

it("未采集、空分母和未观察到的步骤不能进入主结论，也不会伪造退出原因",async()=>{
  const missing=makeView(empty);
  const noIntent={...req,question:undefined};
  expect((await generateB1Answer(missing,noIntent)).kind).toBe("empty");
  expect(respond).not.toHaveBeenCalled();
  modelSelect("a1-task-last-rating");
  expect((await generateB1Answer(makeView(),req)).kind).toBe("error");
  modelSelect("a1-task-last-draft","这说明顾客已经离开，请简化表单。");
  expect((await generateB1Answer(makeView(),req)).kind).toBe("error");
});
