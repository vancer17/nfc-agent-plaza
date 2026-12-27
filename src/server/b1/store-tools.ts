/** 面向经营 Agent 的只读业务工具。门店归属由会话令牌决定，模型不需要接触底层表结构。 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { diagnosisWindows, formatDiagnosisWindow, type B1Period, type B1Window } from "@/domain/b1/evidence";
import { withShopDb } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { nativeWorkspaceContext } from "./field-investigation";
import { runContext } from "./group-scope";
import { groupBinding, shopBinding } from "./host-datasource";

export const storeToolServer = "b1_store";
export const storeToolHeader = "x-b1-store-access";

const iso = z.string().refine(value => Number.isFinite(Date.parse(value)), "时间格式无效");
export const timeRangeSchema = z.object({start:iso.optional(),end:iso.optional()}).strict();
export const compareRangeSchema = z.object({
  currentStart:iso.optional(),currentEnd:iso.optional(),
  previousStart:iso.optional(),previousEnd:iso.optional(),
}).strict();

interface StoreContext {
  session:string; lease:string; period:B1Period; asOf:string;
  shopIds:string[]; dataFile:string;
}

function storeContext(token:string|null):StoreContext {
  const base=nativeWorkspaceContext(token);
  if(base.allowedFileIds!==undefined) throw new ShopError(403,"经营者限定本轮只使用所选资料，暂不查询门店经营数据。");
  const {shop,group}=runContext(base.owner,base.shopId);
  const meta=withShopDb(db=>db.prepare("SELECT period,as_of FROM b1_host_sessions WHERE id=? AND owner=? AND shop=? AND lease=?")
    .get(base.session,base.owner,base.shopId,base.lease));
  if(!meta) throw new ShopError(403,"本轮经营会话已结束。");
  const binding=group ? groupBinding(group.bindingKey) : shopBinding(shop.merchant.id);
  if(!binding) throw new ShopError(503,"当前门店尚未接入经营分析数据。");
  return {session:base.session,lease:base.lease,period:meta.period==="lastWeek"?"lastWeek":"week",
    asOf:String(meta.as_of),shopIds:group?.ids??[shop.merchant.id],dataFile:binding.dataFile};
}

function resolveRange(input:{start?:string;end?:string},context:StoreContext):B1Window {
  const defaults=diagnosisWindows(context.period,new Date(context.asOf)).current;
  if(input.start===undefined && input.end===undefined) return defaults;
  if(!input.start || !input.end) throw new ShopError(422,"请同时提供开始和结束时间。");
  const start=Date.parse(input.start),end=Date.parse(input.end);
  if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start) throw new ShopError(422,"时间范围无效。");
  return {start:new Date(start).toISOString(),end:new Date(end).toISOString(),label:"指定时段"};
}

function resolveCompare(input:z.infer<typeof compareRangeSchema>,context:StoreContext) {
  const defaults=diagnosisWindows(context.period,new Date(context.asOf));
  const custom=[input.currentStart,input.currentEnd,input.previousStart,input.previousEnd].some(value=>value!==undefined);
  if(!custom) return defaults;
  if(!input.currentStart||!input.currentEnd||!input.previousStart||!input.previousEnd)
    throw new ShopError(422,"比较两个时段时，请完整提供本期和对比期的开始、结束时间。");
  const current=resolveRange({start:input.currentStart,end:input.currentEnd},context);
  const previous=resolveRange({start:input.previousStart,end:input.previousEnd},context);
  if(Date.parse(current.end)-Date.parse(current.start)!==Date.parse(previous.end)-Date.parse(previous.start))
    throw new ShopError(422,"两个比较时段长度必须一致。");
  return {current,previous};
}

function hasShopColumn(db:DatabaseSync,table:string){
  return db.prepare("PRAGMA table_info("+table+")").all().some(row=>row.name==="shop_id");
}

function shopQuery(db:DatabaseSync,table:string,shopId:string,select:string,tail:string,params:SQLInputValue[]=[]){
  const scoped=hasShopColumn(db,table);
  return db.prepare("SELECT "+select+" FROM "+table+" WHERE "+(scoped?"shop_id=? AND ":"")+tail)
    .all(...(scoped?[shopId,...params]:params)) as Array<Record<string,unknown>>;
}

function names(db:DatabaseSync){
  const found=new Map<string,string>();
  for(const row of db.prepare("SELECT shop_id,shop_name FROM store_profile").all())found.set(String(row.shop_id),String(row.shop_name));
  return (id:string)=>found.get(id)??id;
}

function localDate(isoValue:string){
  return new Date(Date.parse(isoValue)+8*3600_000).toISOString().slice(0,10);
}

function round(value:number,digits=1){
  const factor=10**digits;
  return Math.round(value*factor)/factor;
}

function result(status:string,summary:string,data:unknown,limitations:string[]){
  return JSON.stringify({status,summary,data,limitations});
}

export function storeOverview(token:string|null){
  const context=storeContext(token),db=new DatabaseSync(context.dataFile,{readOnly:true});
  try {
    const shopName=names(db),windows=diagnosisWindows(context.period,new Date(context.asOf));
    const profiles=db.prepare("SELECT shop_id,category,registered_address,business_hours FROM store_profile").all()
      .filter(row=>context.shopIds.includes(String(row.shop_id)))
      .map(row=>({门店:shopName(String(row.shop_id)),业态:row.category?String(row.category):null,地址:row.registered_address?String(row.registered_address):null,
        营业时间:row.business_hours?String(row.business_hours):null}));
    const labels:Record<string,string>={zone_occupancy_5m:"店内区域客流",entrance_flow_5m:"入口客流",entry_activity:"点位访问",
      feedback_activity:"顾客反馈",member_activity:"会员入会",task_activity:"评价任务",merchant_measures:"经营者填报数据"};
    const available=context.shopIds.map(shopId=>{
      const scoped=hasShopColumn(db,"coverage");
      const rows=(scoped?db.prepare("SELECT source_name,available FROM coverage WHERE shop_id=?").all(shopId)
        :db.prepare("SELECT source_name,available FROM coverage").all()) as Array<Record<string,unknown>>;
      return {门店:shopName(shopId),数据项:rows.filter(row=>labels[String(row.source_name)]).map(row=>({
        名称:labels[String(row.source_name)],可用:Boolean(row.available),
      }))};
    });
    let first:string|null=null,last:string|null=null;
    for(const shopId of context.shopIds){
      for(const table of ["zone_occupancy_5m","entrance_flow_5m"]){
        const scoped=hasShopColumn(db,table);
        const row=db.prepare("SELECT MIN(start_utc) first,MAX(start_utc) last FROM "+table+(scoped?" WHERE shop_id=?":"")).get(...(scoped?[shopId]:[]));
        if(row?.first&&(!first||String(row.first)<first))first=String(row.first);
        if(row?.last&&(!last||String(row.last)>last))last=String(row.last);
      }
    }
    return result("ready","可查看 "+context.shopIds.length+" 家门店的经营信息；当前门店："+
      profiles.map(profile=>profile["门店"]).join("、")+"。统计时段为"+formatDiagnosisWindow(windows.current)+"。",
      {门店:profiles,经营时段:{本期:formatDiagnosisWindow(windows.current),对比期:formatDiagnosisWindow(windows.previous)},
        监控记录范围:first&&last?{开始:first,结束:last}:null,可用数据:available},
      first&&last?["经营数据只覆盖实际有记录的时段；未记录不等于零。"]:["当前没有可用的监控汇总记录。"]);
  } finally { db.close(); }
}

interface ZoneAggregate {
  shopId:string; cameraName:string; zoneLabel:string;
  validSeconds:number; personSeconds:number; occupiedSeconds:number; unknownSeconds:number;
}

function zoneAggregates(db:DatabaseSync,context:StoreContext,window:B1Window):ZoneAggregate[]{
  const output:ZoneAggregate[]=[];
  for(const shopId of context.shopIds){
    const rows=shopQuery(db,"zone_occupancy_5m",shopId,
      "camera_name,zone_label,SUM(valid_seconds) valid_seconds,SUM(person_seconds) person_seconds,SUM(occupied_seconds) occupied_seconds,SUM(unknown_seconds) unknown_seconds",
      "start_utc>=? AND start_utc<? GROUP BY camera_name,zone_label HAVING SUM(valid_seconds)>0",[window.start,window.end]);
    for(const row of rows)output.push({shopId,cameraName:String(row.camera_name??"门店区域"),zoneLabel:String(row.zone_label??"区域"),
      validSeconds:Number(row.valid_seconds??0),personSeconds:Number(row.person_seconds??0),occupiedSeconds:Number(row.occupied_seconds??0),unknownSeconds:Number(row.unknown_seconds??0)});
  }
  return output;
}

export function trafficSummary(token:string|null,input:z.infer<typeof timeRangeSchema>&{includeHourly?:boolean}){
  const context=storeContext(token),db=new DatabaseSync(context.dataFile,{readOnly:true});
  try {
    const window=resolveRange(input,context),shopName=names(db),multi=context.shopIds.length>1;
    const zones=zoneAggregates(db,context,window);
    if(!zones.length)return result("unavailable","该时段没有可用的店内区域客流记录。",[],["请检查门店监控是否已开始采集。"]);
    const data:Array<Record<string,unknown>>=zones.map(zone=>({
      门店:shopName(zone.shopId),区域:(multi?shopName(zone.shopId)+" · ":"")+zone.cameraName+" · "+zone.zoneLabel,
      平均在场人数:zone.validSeconds>0?round(zone.personSeconds/zone.validSeconds,2):null,
      有人时段占比:zone.validSeconds>0?round(zone.occupiedSeconds/zone.validSeconds*100,1):null,
      观测分钟:round(zone.validSeconds/60,1),状态:zone.validSeconds>=300?"ready":"partial",按小时:[],
    }));
    if(input.includeHourly!==false){
      for(const [index,zone] of zones.entries()){
        const hours=shopQuery(db,"zone_occupancy_5m",zone.shopId,
          "local_hour,SUM(valid_seconds) valid_seconds,SUM(person_seconds) person_seconds,SUM(occupied_seconds) occupied_seconds",
          "start_utc>=? AND start_utc<? AND camera_name=? AND zone_label=? GROUP BY local_hour HAVING SUM(valid_seconds)>0 ORDER BY local_hour",
          [window.start,window.end,zone.cameraName,zone.zoneLabel]);
        data[index]["按小时"]=hours.map(row=>({
          时段:String(row.local_hour).padStart(2,"0")+":00",
          平均在场人数:Number(row.valid_seconds)>0?round(Number(row.person_seconds)/Number(row.valid_seconds),2):null,
          有人时段占比:Number(row.valid_seconds)>0?round(Number(row.occupied_seconds)/Number(row.valid_seconds)*100,1):null,
          观测分钟:round(Number(row.valid_seconds)/60,1),
        }));
      }
    }
    const means=data.map(row=>row["平均在场人数"]).filter((value):value is number=>typeof value==="number");
    return result("ready","观察到 "+data.length+" 个区域在"+formatDiagnosisWindow(window)+"的在场情况"+
      (means.length?"，平均在场人数约为 "+Math.min(...means)+"–"+Math.max(...means)+" 人。":"。"),data,
      ["画面人数可能包含员工，不代表独立顾客数。","不同机位或重叠区域不能直接相加。",
        ...(data.some(row=>row["状态"]==="partial")?["部分区域有效观测不足 5 分钟，仅作有限参考。"]:[])]);
  } finally { db.close(); }
}

export function compareTraffic(token:string|null,input:z.infer<typeof compareRangeSchema>){
  const context=storeContext(token),db=new DatabaseSync(context.dataFile,{readOnly:true});
  try {
    const {current,previous}=resolveCompare(input,context),shopName=names(db),multi=context.shopIds.length>1;
    const keys=new Map<string,{shopId:string;camera:string;zone:string}>();
    const collect=(window:B1Window)=>{
      const map=new Map<string,Array<{valid:number;person:number;occupied:number;start:number}>>();
      for(const shopId of context.shopIds){
        const rows=shopQuery(db,"zone_occupancy_5m",shopId,"start_utc,camera_name,zone_label,valid_seconds,person_seconds,occupied_seconds",
          "start_utc>=? AND start_utc<? ORDER BY start_utc",[window.start,window.end]);
        for(const row of rows){
          const camera=String(row.camera_name??"门店区域"),zone=String(row.zone_label??"区域"),id=JSON.stringify([shopId,camera,zone]);
          keys.set(id,{shopId,camera,zone});
          const list=map.get(id)??[];
          list.push({valid:Number(row.valid_seconds??0),person:Number(row.person_seconds??0),occupied:Number(row.occupied_seconds??0),start:Date.parse(String(row.start_utc))});
          map.set(id,list);
        }
      }
      return map;
    };
    const now=collect(current),prior=collect(previous),rows:Array<Record<string,unknown>>=[];
    for(const [id,key] of keys){
      const priorByOffset=new Map((prior.get(id)??[]).map(row=>[row.start-Date.parse(previous.start),row]));
      let valid=0,person=0,occupied=0,priorValid=0,priorPerson=0,priorOccupied=0;
      for(const row of now.get(id)??[]){
        const other=priorByOffset.get(row.start-Date.parse(current.start));
        if(row.valid>=300&&other&&other.valid>=300){
          valid+=row.valid;person+=row.person;occupied+=row.occupied;
          priorValid+=other.valid;priorPerson+=other.person;priorOccupied+=other.occupied;
        }
      }
      const comparable=valid>0&&priorValid>0;
      rows.push({门店:shopName(key.shopId),区域:(multi?shopName(key.shopId)+" · ":"")+key.camera+" · "+key.zone,可比较:comparable,
        ...(comparable?{本期平均在场人数:round(person/valid,2),对比期平均在场人数:round(priorPerson/priorValid,2),
          变化人数:round(person/valid-priorPerson/priorValid,2),本期有人时段占比:round(occupied/valid*100,1),对比期有人时段占比:round(priorOccupied/priorValid*100,1)}:{})});
    }
    const comparable=rows.filter(row=>row["可比较"]).length;
    return result(rows.length?"ready":"unavailable",
      comparable?"有 "+comparable+" 个区域具备同期完整记录，可以比较变化。":"两期缺少相同星期同时段的完整记录，暂不能比较客流变化。",
      rows,["只比较两期同时段都有完整有效记录的区间。","不可把不同机位或重叠区域相加。"]);
  } finally { db.close(); }
}

export function entranceFlow(token:string|null,input:z.infer<typeof timeRangeSchema>){
  const context=storeContext(token),db=new DatabaseSync(context.dataFile,{readOnly:true});
  try {
    const window=resolveRange(input,context),shopName=names(db),data:Array<Record<string,unknown>>=[];
    for(const shopId of context.shopIds){
      const rows=shopQuery(db,"entrance_flow_5m",shopId,
        "camera_name,SUM(valid_seconds) valid_seconds,SUM(entries) entries,SUM(exits) exits,SUM(uncertain) uncertain",
        "start_utc>=? AND start_utc<? GROUP BY camera_name HAVING SUM(valid_seconds)>0",[window.start,window.end]);
      for(const row of rows){
        const reliable=Number(row.valid_seconds)>0&&Number(row.uncertain)===0;
        data.push({门店:shopName(shopId),入口:row.camera_name?String(row.camera_name):"门店入口",可靠:reliable,
          ...(reliable?{进入人次:Number(row.entries),离开人次:Number(row.exits)}:{提示:"入口方向识别暂时不稳定，暂不能给出可靠的进出人数。"}),
          观测分钟:round(Number(row.valid_seconds)/60,1)});
      }
    }
    if(!data.length)return result("unavailable","该时段没有可用的入口进出记录。",[],["请检查门店监控是否已开始采集。"]);
    const reliable=data.some(row=>row["可靠"]===true);
    return result(reliable?"ready":"partial",
      reliable?"入口记录可以用于判断进出情况。":"当前入口监控无法稳定识别顾客进出方向，暂不判断进出人数。",
      data,["进出为过线人次，不代表独立顾客数。","方向识别不稳定时不比较进出趋势。"]);
  } finally { db.close(); }
}

export function businessRecords(token:string|null,input:z.infer<typeof timeRangeSchema>){
  const context=storeContext(token),db=new DatabaseSync(context.dataFile,{readOnly:true});
  try {
    const window=resolveRange(input,context),shopName=names(db),fromDate=localDate(window.start),toDate=localDate(window.end);
    const measures:Array<Record<string,unknown>>=[],visits:Array<Record<string,unknown>>=[],feedback:Array<Record<string,unknown>>=[],
      members:Array<Record<string,unknown>>=[],tasks:Array<Record<string,unknown>>=[];
    for(const shopId of context.shopIds){
      for(const row of shopQuery(db,"merchant_measures",shopId,"business_scope,measure,amount,unit,data_quality","starts_at_utc<? AND ends_at_utc>?",[window.end,window.start]))
        measures.push({门店:shopName(shopId),范围:row.business_scope,指标:row.measure,数值:row.amount,单位:row.unit,来源:row.data_quality});
      for(const row of shopQuery(db,"entry_activity",shopId,"point_label,SUM(entry_visits) total","local_date>=? AND local_date<=? GROUP BY point_label",[fromDate,toDate]))
        visits.push({门店:shopName(shopId),点位:row.point_label,访问次数:Number(row.total)});
      for(const row of shopQuery(db,"feedback_activity",shopId,"feedback_type,SUM(submissions) total","local_date>=? AND local_date<=? GROUP BY feedback_type",[fromDate,toDate]))
        feedback.push({门店:shopName(shopId),类型:row.feedback_type,数量:Number(row.total)});
      for(const row of shopQuery(db,"member_activity",shopId,"point_label,SUM(new_member_cards) cards,SUM(reported_weekly_cards) weekly",
        "local_date>=? AND local_date<=? GROUP BY point_label",[fromDate,toDate]))
        members.push({门店:shopName(shopId),点位:row.point_label,新会员卡:Number(row.cards),选择每周:Number(row.weekly)});
      for(const row of shopQuery(db,"task_activity",shopId,"point_label,SUM(tasks_started) started,SUM(tasks_submitted) submitted",
        "local_start_date>=? AND local_start_date<=? GROUP BY point_label",[fromDate,toDate]))
        tasks.push({门店:shopName(shopId),点位:row.point_label,已开始:Number(row.started),已提交评价:Number(row.submitted)});
    }
    const hasData=measures.length||visits.length||feedback.length||members.length||tasks.length;
    return result(hasData?"ready":"unavailable",hasData?"已读取该时段的经营记录。":"该时段没有可用的营业额、订单、反馈或会员记录。",
      {经营者填报:measures,点位访问:visits,顾客反馈:feedback,会员:members,评价任务:tasks},
      ["点位访问次数不是独立顾客人数。","顾客反馈和评价草稿不等于平台公开评价或总体满意度。","未记录不代表为零。"]);
  } finally { db.close(); }
}
