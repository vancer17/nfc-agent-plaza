/** 单店经营补数的重试、竞争写入、时窗及浏览器工具结果绑定。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { diagnosisWindows, type B1Evidence } from "@/domain/b1/evidence";
import type { B1MeasureInput } from "@/domain/b1/diagnosis";
import { createShop } from "@/server/shops/store";
import { validB1Request } from "./validation";
import { merchantSupplement } from "./chat-supplement";
import { readB1Inputs, readB1Question, readChatMeasures, listB1Windows, rememberB1Question, removeB1Location, saveB1Input } from "./private-inputs";

let directory: string;
const end = new Date("2026-09-08T04:00:00Z");
function evidence(shopId:string, asOf=end): B1Evidence {
  return {shopId, period:"week", asOf:asOf.toISOString(),...diagnosisWindows("week",asOf),facts:[],coverage:[]};
}
const input: B1MeasureInput = {kind:"staffing",scope:"午市前厅",estimated:false,revision:0,previous:[160,40],current:[180,36]};

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(),"b1-private-"));
  vi.stubEnv("SHOP_DATA_DIR",directory);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(directory,{recursive:true,force:true}); });

it("明确保存的经营补录按店及周期重开，保留零值和空缺并拒绝单位变化",
  /** 直接通过经营资料读写接口复核两类指标，不启动对话服务。 */
  (): void => {
    const a = evidence(createShop("owner", { name: "甲店", category: "restaurant" }).merchant.id);
    const b = evidence(createShop("owner", { name: "乙店", category: "restaurant" }).merchant.id);
    const metric = { label: "预约取消", unit: "笔", current: 10 };
    const detail = { scope: "堂食", estimated: false, saveToShop: true };
    merchantSupplement(a.shopId, a.period, a.asOf, { ...detail, metrics: [
      { metric: "orders", previous: 100, current: 0 }, metric,
    ] });
    expect(
      /** 相同店、周期、范围下改用另一单位，原始记录必须保留。 */
      (): string => merchantSupplement(a.shopId, a.period, a.asOf, {
        ...detail, metrics: [{ ...metric, unit: "人", current: 20 }],
      }),
    ).toThrow("相同单位");
    expect(readChatMeasures(a)).toEqual([
      { scope: "堂食", label: "已支付订单", unit: "单", previous: 100, current: 0, estimated: false },
      { scope: "堂食", ...metric, previous: null, estimated: false },
    ]);
    expect(listB1Windows(a.shopId)).toEqual([{ period: "week", asOf: a.asOf, kinds: ["chat"] }]);
    expect(readChatMeasures(evidence(a.shopId, new Date(end.getTime() + 60000)))).toEqual([]);
    expect(listB1Windows(b.shopId)).toEqual([]);
  },
);

it("相同补数幂等，更正需匹配版本，其他店和不等长窗口均没有这笔经营资料", () => {
  const a = evidence(createShop("owner-a",{name:"诊断样本甲",category:"restaurant"}).merchant.id);
  const b = evidence(createShop("owner-b",{name:"诊断样本乙",category:"restaurant"}).merchant.id);
  expect(saveB1Input(a,input).revision).toBe(1);
  expect(saveB1Input(a,input).revision).toBe(1);
  expect(()=>saveB1Input(a,{...input,current:[180,45]})).toThrow(/更新/);
  expect(saveB1Input(a,{...input,current:[180,45],revision:1}).revision).toBe(2);
  expect(readB1Inputs(a).staffing?.current).toEqual([180,45]);
  expect(readB1Inputs(b).staffing).toBeNull();
  expect(listB1Windows(a.shopId)).toEqual([{period:"week",asOf:end.toISOString(),kinds:["staffing"]}]);
  expect(listB1Windows(b.shopId)).toEqual([]);
  expect(readB1Inputs(evidence(a.shopId,new Date(end.getTime()+60000))).staffing).toBeNull();
});

it("临时位置不持久化，门店位置仅在经营者确认保存时跨周期读取，工具调用不能跨店或跨时段续接", () => {
  const a=evidence(createShop("a",{name:"甲店",category:"hotel"}).merchant.id);
  const b=evidence(createShop("b",{name:"乙店",category:"hotel"}).merchant.id);
  saveB1Input(a,{kind:"location",label:"登记地址",revision:0,save:false});
  expect(readB1Inputs(a).location).toBeNull();
  saveB1Input(a,{kind:"location",label:"确认商圈",revision:0,save:true});
  expect(readB1Inputs(evidence(a.shopId,new Date(end.getTime()+7*86400000))).location?.label).toBe("确认商圈");
  expect(readB1Inputs(b).location).toBeNull();
  expect(()=>removeB1Location(a.shopId,9)).toThrow(/更新/);
  removeB1Location(a.shopId,1);
  expect(readB1Inputs(a).location).toBeNull();
  expect(saveB1Input(a,{kind:"location",label:"新址",revision:0,save:true}).revision).toBe(3);
  expect(()=>removeB1Location(a.shopId,1)).toThrow(/更新/);
  rememberB1Question(a,{callId:"tool-42",topic:"cash",text:"收付是多少",reason:"核对同期"});
  expect(readB1Question(a,"tool-42").topic).toBe("cash");
  expect(()=>readB1Question(b,"tool-42")).toThrow(/周期/);
  expect(()=>readB1Question(evidence(a.shopId,new Date(end.getTime()+1000)),"tool-42")).toThrow();
});

it("缺值、负数、跨主题与客户端伪造指标无法作为可信输入", () => {
  const base = {period:"week",asOf:end.toISOString(),goal:"staffing",input};
  expect(validB1Request(base).input?.kind).toBe("staffing");
  for(const invalid of [
    {...base, input:{...input,current:[12,null]}}, {...base, input:{...input,current:[4,-2]}},
    {...base,input:{...input,current:[1.1,5]}},{...base,goal:"cash"},{...base,evidence:{value:100}},
  ]) expect(()=>validB1Request(invalid)).toThrow();
});
