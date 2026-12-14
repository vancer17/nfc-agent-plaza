/** 自愿开启的真实模型联调，仅使用临时样本及虚构经营数字；普通回归不消耗模型额度。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { diagnosisWindows } from "@/domain/b1/evidence";
import type { B1Request, B1View } from "@/domain/b1/diagnosis";
import { createShop } from "@/server/shops/store";
import { generateB1Answer } from "./generate";
import { readB1Question } from "./private-inputs";

it.skipIf(process.env.B1_LIVE_TEST !== "1")("百炼真实追问及工具回传，补录和更正后的解释分别锚定新负荷",async () => {
  const dir = mkdtempSync(path.join(tmpdir(),"b1-live-"));
  vi.stubEnv("SHOP_DATA_DIR",dir);
  try {
    const shopId = createShop("smoke",{name:"虚构联调店",category:"restaurant"}).merchant.id;
    const date = new Date();
    const evidence = {shopId,period:"week" as const,asOf:date.toISOString(),...diagnosisWindows("week",date),facts:[],coverage:[]};
    const view:B1View={evidence,inputs:{staffing:null,cash:null,location:null},tables:{staffing:[],cash:[]},answer:null};
    const req:B1Request={period:"week",asOf:evidence.asOf,goal:"staffing",question:"午市前厅有点忙，是否需要调班？"};
    const first=await generateB1Answer(view,req);
    expect(first).toMatchObject({kind:"question",topic:"staffing"});
    if(first.kind!=="question") throw Error("未返回真实工具提问");
    expect(first.text).toContain("实际总工时");
    for (const goal of ["cash","location"] as const) {
      const result = await generateB1Answer(view, {...req, goal,question:""});
      expect(result).toMatchObject({kind:"question",topic:goal});
      expect(result.text).toContain(goal === "cash" ? "汇总" : "门店地址");
      expect(result.text).not.toMatch(/员工姓名|个人账号|打卡|流水明细/);
    }
    const pending=readB1Question(evidence,first.callId);
    for(const hours of [36,45]){
      const saved={kind:"staffing" as const,scope:"午市前厅",revision:1,estimated:false,previous:[160,40],current:[180,hours]};
      view.inputs.staffing=saved;
      view.tables.staffing=[
        {label:"已完成订单",unit:"单",previous:160,current:180},
        {label:"实际工时",unit:"小时",previous:40,current:hours},
        {label:"每工时完成订单",unit:"单/工时",previous:4,current:180/hours},
      ];
      const response=await generateB1Answer(view,{...req,input:saved},hours===36?pending:undefined);
      expect(response).toMatchObject({kind:"report",action:{href:"#b1-staffing"}});
      expect(response.text).toContain(hours===36?"25%":"持平");
    }
  } finally { vi.unstubAllEnvs(); rmSync(dir,{recursive:true,force:true}); }
},60000);
