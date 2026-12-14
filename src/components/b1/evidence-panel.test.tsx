/** 回归经营依据的逐层核对，以及采集缺失、填报留空和实际零值。 */
import {fireEvent,render,screen} from "@testing-library/react";
import {describe,expect,it} from "vitest";
import type {B1View} from "@/domain/b1/diagnosis";
import {diagnosisWindows} from "@/domain/b1/evidence";
import {EvidencePanel} from "./evidence-panel";

const time=new Date("2026-12-08T03:15:00Z");
const view:B1View={answer:null,inputs:{cash:null,staffing:null,location:null},tables:{cash:[],staffing:[]},
  chatMeasures:[{label:"午市订单",scope:"堂食",unit:"单",current:0,previous:null,estimated:true}],
  evidence:{shopId:"synthetic",period:"week",asOf:time.toISOString(),...diagnosisWindows("week",time),
    facts:[{id:"visits",kind:"visits",label:"门店点位入口访问",value:0,previous:0,unit:"次",
      description:"窗口中已保存的入口访问次数。",href:"/merchant/touchpoints?b1Fact=visits",actionLabel:"查看入口访问"}],coverage:["仅可核对门店记录。"]}};

describe("经营依据核对",()=>{
  it("先显示来源，仅在打开指标后显示原始记录；返回时焦点落到原指标",()=>{
    render(<EvidencePanel view={view} windowInfo={<div>示例门店</div>}/>);
    expect(screen.queryByRole("link")).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:/点位入口访问.*两期无记录/}));
    expect(screen.getByText(/完整采集时段待核实/)).toBeVisible();
    fireEvent.click(screen.getByRole("button",{name:"门店点位入口访问"}));
    expect(screen.getByRole("link",{name:"对照期原始记录"})).toHaveAttribute("href","/merchant/touchpoints?b1Fact=visits&comparison=previous");
    expect(screen.getByRole("heading",{name:"门店点位入口访问"})).toHaveFocus();
    fireEvent.click(screen.getByRole("button",{name:"点位入口访问"}));
    expect(screen.getByRole("button",{name:"门店点位入口访问"})).toHaveFocus();
  });
  it("同窗口的估算 0 与未填一期独立呈现",()=>{
    render(<EvidencePanel view={view} windowInfo={<div>示例门店</div>}/>);
    fireEvent.click(screen.getByRole("button",{name:/经营者填报.*部分指标缺值/}));
    expect(screen.getByRole("cell",{name:"未填"})).toBeVisible();
    expect(screen.getByRole("cell",{name:"约 0 单"})).toBeVisible();
    fireEvent.click(screen.getByRole("button",{name:/午市订单/}));
    expect(screen.getByText("对话中保存的经营数据 · 商家估算")).toBeVisible();
  });
});
