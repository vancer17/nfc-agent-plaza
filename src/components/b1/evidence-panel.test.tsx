/** 回归经营依据的逐层核对，以及采集缺失、填报留空和实际零值。 */
import {fireEvent,render,screen,within} from "@testing-library/react";
import {describe,expect,it} from "vitest";
import type {B1View} from "@/domain/b1/diagnosis";
import type {TrafficMetrics,TrafficSeries} from "@/domain/b1/traffic";
import {diagnosisWindows} from "@/domain/b1/evidence";
import type {B1MapResult} from "@/domain/b1/map-investigation";
import {FieldEvidenceList} from "./field-evidence";
import {EvidencePanel} from "./evidence-panel";

const time=new Date("2026-12-08T03:15:00Z");
const view:B1View={inputs:{cash:null,staffing:null,location:null},tables:{cash:[],staffing:[]},
  chatMeasures:[{label:"午市订单",scope:"堂食",unit:"单",current:0,previous:null,estimated:true}],
  evidence:{shopId:"synthetic",period:"week",asOf:time.toISOString(),...diagnosisWindows("week",time),
    facts:[{id:"visits",kind:"visits",label:"点位访问次数",value:0,previous:0,unit:"次",
      description:"窗口中已保存的点位访问次数。",href:"/merchant/touchpoints?b1Fact=visits",actionLabel:"查看点位访问"}],coverage:["仅可核对门店记录。"]}};

describe("经营依据核对",()=>{
  it("先显示来源，仅在打开指标后显示原始记录；返回时焦点落到原指标",()=>{
    render(<EvidencePanel view={view} windowInfo={<div>示例门店</div>}/>);
    expect(screen.queryByRole("link")).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:/点位访问.*两期无记录/}));
    expect(screen.getByText(/同一顾客可以多次访问点位/)).toBeVisible();
    fireEvent.click(screen.getByRole("button",{name:"点位访问次数"}));
    expect(screen.getByRole("link",{name:"上周同期原始记录"})).toHaveAttribute("href","/merchant/touchpoints?b1Fact=visits&comparison=previous");
    expect(screen.getByRole("heading",{name:"点位访问次数"})).toHaveFocus();
    fireEvent.click(screen.getByRole("button",{name:"点位访问"}));
    expect(screen.getByRole("button",{name:"点位访问次数"})).toHaveFocus();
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

const zero:TrafficMetrics={validSeconds:300,unknownSeconds:0,personMinutes:0,meanPeople:0,occupiedPercent:0,p95People:0,entries:null,exits:null,uncertain:null};
const empty:TrafficMetrics={...zero,validSeconds:0,personMinutes:null,meanPeople:null,occupiedPercent:null,p95People:null};
const zone:TrafficSeries={camera:"cam_23",cameraName:"正门",label:"展示区",area:"z",revision:1,quality:"main",
  current:zero,previous:empty,hours:[{hour:9,metrics:zero}]};
const gate:TrafficSeries={...zone,area:null,label:"门线",current:{...empty,validSeconds:300,entries:4,exits:1,uncertain:0},hours:[]};

function display(series:TrafficSeries[],initialSource?:"traffic") {
  const evidence={...view.evidence,...diagnosisWindows("week",new Date("2026-12-08T03:18:29Z")),
    traffic:{status:"ready" as const,windowSeconds:600,series}};
  return render(<EvidencePanel view={{...view,evidence}} initialSource={initialSource} windowInfo={null}/>);
}

describe("门店客流简表",()=>{
  it("已结束的时段如实显示零值，未采集显示横线。技术说明及分位数不进入商户页面",()=>{
    const {container}=display([zone,{...zone,area:"z2",label:"收银区",current:empty,hours:[]}]);
    expect(container).not.toHaveTextContent(/其他采集说明|仅可核对门店记录/);
    fireEvent.click(screen.getByRole("button",{name:/门店客流.*已有数据/}));
    expect(screen.getByText(/2026\/12\/08 11:15/)).toBeVisible();
    expect(screen.getByRole("row",{name:/展示区/})).toHaveTextContent("0 人分钟0 人0%");
    expect(screen.getByRole("row",{name:/收银区/})).toHaveTextContent("—");
    expect(container).not.toHaveTextContent(/cam_23|正门|码流|修订|P95|更多统计|统计口径|覆盖率|有效观测|位置不确定|空闲率/);
    expect(screen.getAllByText(/暂无可比较的同期数据/)).toHaveLength(1);
    fireEvent.click(screen.getByText("查看分时趋势"));
    expect(screen.getByText("09:00 – 10:00")).toBeVisible();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("同名区域加机位，多个出入口单列，分时仅用一个入口选择",()=>{
    display([zone,{...zone,camera:"back",cameraName:"侧门"},
      gate,{...gate,camera:"back",cameraName:"侧门",current:{...gate.current,entries:7}}],"traffic");
    const gates=within(screen.getByRole("table",{name:"出入口"}));
    expect(gates.getByRole("row",{name:/正门/})).toHaveTextContent("正门41");
    expect(gates.getByRole("row",{name:/侧门/})).toHaveTextContent("侧门71");
    expect(screen.getByRole("rowheader",{name:"正门 · 展示区"})).toBeVisible();
    expect(screen.getByRole("rowheader",{name:"侧门 · 展示区"})).toBeVisible();
    fireEvent.click(screen.getByText("查看分时趋势"));
    const select=screen.getByRole("combobox",{name:"分时对象"});
    expect(within(select).getAllByRole("option")).toHaveLength(2);
    fireEvent.change(select,{target:{value:"侧门 · 展示区"}});
    expect(screen.getByRole("table",{name:"侧门 · 展示区分时趋势"})).toBeVisible();
    fireEvent.click(screen.getByRole("button",{name:"全部来源"}));
    expect(screen.getByRole("button",{name:/门店客流/})).toHaveFocus();
  });

  it("门线无确认时提示异常，不显示零进出、未确认次数或趋势",()=>{
    const current={...gate.current,entries:0,exits:0,uncertain:162};
    const {container}=display([{...gate,current,hours:[{hour:9,metrics:current}]}],"traffic");
    expect(screen.getByText("进出统计暂不可靠")).toBeVisible();
    expect(container).not.toHaveTextContent(/方向未确认|162|查看分时趋势/);
    expect(screen.queryByRole("cell",{name:"0"})).toBeNull();
  });

  it("有未确认的过线时保留已确认结果，不参与比较，未确认的小时不呈现假零",()=>{
    const current={...gate.current,uncertain:3};
    const {container}=display([{...gate,current,previous:gate.current,
      matched:{current:gate.current,previous:gate.current},
      hours:[{hour:8,metrics:{...current,entries:0,exits:0}},{hour:9,metrics:gate.current}]}],"traffic");
    expect(screen.getByText(/仅统计方向已确认的进出/)).toBeVisible();
    expect(container).not.toHaveTextContent("持平");
    expect(screen.getByRole("row",{name:/正门/})).toHaveTextContent("正门41");
    fireEvent.click(screen.getByText("查看分时趋势"));
    expect(screen.getByRole("row",{name:/08:00/})).toHaveTextContent("——");
  });

  it("保留全期累计时长与平均人数，变化只取同段数值",()=>{
    const {container}=display([{...zone,current:{...zero,personMinutes:90,meanPeople:2.1,occupiedPercent:53,interrupted:true},
      previous:zero,matched:{current:{...zero,personMinutes:2,meanPeople:.4,occupiedPercent:40},previous:zero}}],"traffic");
    expect(container).toHaveTextContent(/1.5 人小时增加 2 人分钟/);
    expect(container).toHaveTextContent(/2.1 人增加 0.4 人/);
    expect(container).toHaveTextContent(/53%增加 40 个百分点/);
    expect(container).toHaveTextContent("部分时段缺少数据");
    expect(container).toHaveTextContent("两周均有完整记录的相同时段");
  });

  it("未采集时只显示一次提示，不绘制空表。没有开启分析时旧链接回到来源列表",()=>{
    const {unmount}=display([{...zone,current:empty},{...gate,current:empty}],"traffic");
    expect(screen.getByText(/暂无客流数据/)).toBeVisible();
    expect(screen.queryByRole("table")).toBeNull();
    unmount();
    render(<EvidencePanel view={view} windowInfo={null} initialSource="traffic"/>);
    expect(screen.getByRole("heading",{name:"数据来源"})).toBeVisible();
  });
});

it("未启用与暂不可用区分，资料说明不暴露内部功能代号",()=>{
  const evidence={...view.evidence,period:"lastWeek" as const,coverage:["A1 到店评价 / A4 互动任务尚未接入"],
    traffic:{status:"unavailable" as const,series:[],windowSeconds:300}};
  const {container}=render(<EvidencePanel view={{...view,evidence}} windowInfo={null}/>);
  expect(container).not.toHaveTextContent(/A1|A4|其他采集说明/);
  expect(screen.getByText("上上周")).toBeVisible();
  fireEvent.click(screen.getByRole("button",{name:/门店客流.*暂不可用/}));
  expect(screen.getByText(/暂时无法读取门店客流/)).toBeVisible();
  expect(screen.queryByRole("table")).toBeNull();
});

it("没有评价任务时显示业务原因，未采集的周期单独标记",()=>{
  const current={coverage:"full" as const,started:0,completed:0,pending:0,idle:0,rate:null,lastSteps:{},sources:{}};
  const evidence={...view.evidence,funnel:{since:time.toISOString(),idleMinutes:5,current,previous:{...current,coverage:"none" as const},href:"/merchant/touchpoints?funnel=a1"}};
  const {container}=render(<EvidencePanel view={{...view,evidence}} windowInfo={null}/>);
  fireEvent.click(screen.getByRole("button",{name:/到店评价任务/}));
  const row=within(screen.getByRole("row",{name:/完成率/}));
  expect(row.getByRole("cell",{name:"未采集"})).toBeVisible();
  expect(row.getByRole("cell",{name:"暂无评价任务"})).toBeVisible();
  expect(container).not.toHaveTextContent(/分母/);
});

it("现场依据区分已保存入口、已查无匹配和没有获得响应",
  /** 历史定位也带默认半径与空列表。只有服务返回有效的地点数才能显示未匹配。 */
  ():void=>{
    const pin:B1MapResult={
      kind:"map",label:"门店周边调查",status:"ready",observedAt:time.toISOString(),crs:"gcj02",keyword:"",
      center:{lat:31,lng:120,name:"入口"},source:"商户提供的门店位置",radiusMeters:800,notes:[],places:[],
    };
    render(<FieldEvidenceList items={[
      pin,
      {...pin,source:"地图",keyword:"指定地点",counts:{unique:0,raw:0,removed:0,merged:0,ambiguous:0}},
      {...pin,source:"地图",keyword:"另一地点",status:"unavailable"},
    ]}/>);
    expect(screen.getByText("仅定位")).toBeVisible();
    expect(screen.getByText("未匹配").closest("summary")).toHaveTextContent("指定地点");
    expect(screen.getByText("暂不可用").closest("summary")).toHaveTextContent("另一地点");
  },
);

it("百度调查的点位和步行路线使用百度链接，不加载其他平台的底图",
  /** 复用当前入口和已查地点的 GCJ-02 坐标，网页链接不携带服务端凭据。 */
  ():void=>{
    const center={lat:30.1,lng:120.1,name:"正门"};
    const origin={lat:30.101,lng:120.102,name:"少年宫"};
    const source="百度地图";
    const item:B1MapResult={
      kind:"map",label:"门店周边调查",status:"ready",observedAt:time.toISOString(),crs:"gcj02",keyword:"",
      center,source,radiusMeters:800,notes:[],places:[{...origin,source,id:"test",address:"新街",references:[]}],
      route:{source,origin,destination:center,distanceMeters:300,durationSeconds:255,path:[]},
    };
    render(<FieldEvidenceList items={[item]} focus={item}/>);
    expect(screen.queryByText(/高德/)).toBeNull();
    fireEvent.click(screen.getByText(/点位清单/));
    fireEvent.click(screen.getByRole("button",{name:/少年宫/}));
    const marker=new URL(screen.getByRole<HTMLAnchorElement>("link",{name:/在百度地图查看少年宫/}).href);
    const route=new URL(screen.getByRole<HTMLAnchorElement>("link",{name:/在百度地图查看走法/}).href);
    for(const url of [marker,route]){
      expect(url.origin).toBe("https://api.map.baidu.com");
      expect(url.searchParams.has("ak")).toBe(false);
      expect(url.searchParams.get("coord_type")).toBe("gcj02");
    }
    expect(marker.searchParams.get("location")).toBe("30.101,120.102");
    expect(Object.fromEntries(route.searchParams)).toMatchObject({
      origin:"30.101,120.102",destination:"30.1,120.1",mode:"walking",
    });
  },
);
