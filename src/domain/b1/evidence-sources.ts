/** 将同一门店、同一统计窗口的工作台记录整理为可逐项核对的来源。 */
import type {B1Row, B1View} from "./diagnosis";
import type {B1Fact,B1Period} from "./evidence";
import {TASK_STEP_LABEL, type FunnelPeriod, type TaskStep} from "../a1/task";

export interface EvidenceMetric {
  id: string;
  label: string;
  detail?: string;
  previous: string;
  current: string;
  origin: string;
  definition: string;
  reference?: string;
  href?: string;
}

interface EvidenceLink {label: string; href: string}
export interface EvidenceSource {
  id: string;
  label: string;
  state: string;
  tone: "available"|"partial"|"neutral";
  note: string;
  coverage: string;
  metrics: EvidenceMetric[];
  links?: EvidenceLink[];
}

const fmt=new Intl.NumberFormat("zh-CN",{maximumFractionDigits:20});
const numberUnit=(n:number,u:string)=>(u==="%"?fmt.format(n)+"%":fmt.format(n)+" "+u);
const periods=(before:boolean,now:boolean)=>now?(before?"两期有记录":"仅本期有记录"):(before?"本期无记录":"两期无记录");

export function evidencePeriods(period:B1Period) {
  return period==="week"?{current:"本周",previous:"上周同期"}:{current:"上周",previous:"上上周"};
}

function factsSource(id:string,label:string,facts:B1Fact[],note:string,coverage:string):EvidenceSource {
  const before=facts.some(f=>f.previous>0),now=facts.some(f=>f.value>0);
  return {id,label,note,coverage,state:periods(before,now),tone:before&&now?"available":before||now?"partial":"neutral",
    metrics:facts.map(f=>({id:f.id,label:f.label,current:numberUnit(f.value,f.unit),previous:numberUnit(f.previous,f.unit),
      // 说明中已有对应业务总量，不再重复展示计算分母。
      origin:label,href:f.href,definition:f.description}))};
}

function merchantSource(view:B1View):EvidenceSource {
  const metrics:EvidenceMetric[]=[];
  let needsCalculation=false;
  function add(row:B1Row,id:string,scope:string,estimated:boolean,origin:string,definition:string,derived=false){
    const quality=estimated?"商家估算":"按记录填报";
    const value=(n:number|null)=>n===null?(derived?"无法计算":"未填"):(estimated?"约 ":"")+numberUnit(n,row.unit);
    metrics.push({id,label:row.label,detail:scope+" · "+quality,previous:value(row.previous),current:value(row.current),
      origin:origin+" · "+quality,definition,reference:scope});
  }
  for(const row of view.chatMeasures??[]){
    add(row,JSON.stringify(["chat",row.scope,row.label,row.unit,row.estimated]),row.scope,row.estimated,
      "对话中保存的经营数据","经营者为该指标分别填写两期数值，按提交时的范围及单位展示。");
  }
  for(const kind of ["staffing","cash"] as const){
    const input=view.inputs[kind];
    if(!input)continue;
    const rows=view.tables[kind];
    if(!rows.length)needsCalculation=true;
    rows.forEach((row,index)=>{
      const derived=index===input.current.length;
      const formula=kind==="staffing"?"完成订单 ÷ 实际投入工时。工时为 0 时无法计算。":"销售收款 − 实际退款 + 其他流入 − 其他付款。";
      add(row,kind+":"+row.label,input.scope,input.estimated,kind==="staffing"?"订单与排班填报表":"收款与支出填报表",
        derived?formula:"经营者为所选范围填写的两期数值。",derived);
    });
  }
  const rows=view.chatMeasures??[];
  const partial=rows.some(r=>r.current===null||r.previous===null);
  return {id:"merchant",label:"经营者填报",metrics,tone:partial||needsCalculation?"partial":metrics.length?"available":"neutral",
    state:needsCalculation?"计算暂未完成":!metrics.length?"尚未填报":partial?"部分指标缺值":"两期已填报",
    note:needsCalculation?"部分指标还在计算":metrics.length?"门店填报的经营数据":"暂无填报数据",
    coverage:"仅统计门店已保存的填报数据。"};
}

const funnelCoverage={full:"完整采集",partial:"部分时段",none:"未采集"} as const;

function taskSource(f:NonNullable<B1View["evidence"]["funnel"]>,period:B1Period):EvidenceSource {
  const labels=evidencePeriods(period);
  const coverage = [f.current.coverage,f.previous.coverage].every(v=>v==="full")?"":
    labels.current+funnelCoverage[f.current.coverage]+"，"+labels.previous+funnelCoverage[f.previous.coverage]+"。";
  const specs=[
    ["started","主动开始","次","顾客选择评分时计入开始。"],
    ["completed","已完成","次","顾客已确认评价草稿或提交内部反馈。"],
    ["rate","完成率","%","已完成的评价任务数 ÷ 主动开始的评价任务数。"],
    ["pending","观察期内待提交","次","尚未提交，距最后操作未满 "+f.idleMinutes+" 分钟。"],
    ["idle","超过观察期未提交","次","超过 "+f.idleMinutes+" 分钟仍未提交，无法由此确定离开原因。"]
  ] as const;
  const metrics=specs.map(([key,label,unit,definition])=>{
    const value=(p:FunnelPeriod)=>p.coverage==="none"?"未采集":p[key]===null?"暂无评价任务":numberUnit(p[key],unit);
    return {id:key,label,definition,origin:"到店评价任务记录",previous:value(f.previous),current:value(f.current),href:f.href};
  });
  const links=Object.entries(f.current.lastSteps).map(([step,count])=>({
    label:"最后记录在「"+TASK_STEP_LABEL[step as TaskStep]+"」 · "+count+" 次",href:f.href+"&stage="+encodeURIComponent(step)}));
  return {id:"funnel",label:"到店评价任务",state:labels.current+funnelCoverage[f.current.coverage],
    tone:f.current.coverage==="none"?"neutral":f.current.coverage==="partial"?"partial":"available",note:"评价进度与完成率",coverage,metrics,links};
}

/** 没有事件只影响记录数；实际客流、完整采集时长和外部数据源的连接状态须有独立依据。 */
export function evidenceSources(view:B1View):EvidenceSource[]{
  const {facts,funnel}=view.evidence;
  const store=merchantSource(view);
  const sources=[
    factsSource("visits","点位访问",facts.filter(f=>f.kind==="visits"||f.kind==="time"),
      "各点位与分时访问记录","同一顾客可以多次访问点位，实际进店人次请查看门店客流。"),
    factsSource("feedback","顾客评价反馈",facts.filter(f=>f.kind==="feedback"||f.kind==="tag"),
      "内部反馈与顾客确认的评价草稿","仅统计顾客提交的内部反馈和确认的评价草稿。"),
    factsSource("members","会员入会记录",facts.filter(f=>f.kind==="members"),
      "新增会员卡、首次填写的频次与偏好","首次入会时的自报频次与偏好不代表实际复购记录。")
  ].filter(source=>source.metrics.length>0);
  const traffic = view.evidence.traffic;
  if (traffic) {
    const active = traffic.series.some(row => row.current.validSeconds>0);
    sources.unshift({id:"traffic",label:"门店客流",note:"进出人次、区域表现与分时趋势",
      tone:active?"available":"neutral",state:active?"已有数据":traffic.status==="ready"?"暂无数据":"暂不可用",
      coverage:"",metrics:[]});
  }
  return [...sources,store,...(funnel?[taskSource(funnel,view.evidence.period)]:[])];
}
