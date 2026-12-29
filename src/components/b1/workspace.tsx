/** 按所选门店范围恢复经营诊断和依据，资料空间限单店使用。 */
"use client";

import {useCallback,useEffect,useMemo,useRef,useState,type ReactElement} from "react";
import type { B1Processor } from "@/domain/b1/chat";
import {Download,ExternalLink,FileSpreadsheet,FileText} from "lucide-react";
import type {ShopMapPin} from "@/domain/shops";
import type {B1Period,B1View} from "@/domain/b1/diagnosis";
import {MerchantPageHeader} from "@/components/merchant-dashboard/page-header";
import {ShopScopeSelect} from "@/components/merchant-dashboard/shop-scope-select";
import {DiagnosisChat,type DiagnosisChatHandle} from "./chat";
import {diagnosisEndpoint} from "./diagnosis-scope";
import {GroupEvidence} from "./group-evidence";
import {DetailPane,ReportPreviewContext,type ReportPreview} from "./detail-pane";
import {EvidencePanel} from "./evidence-panel";
import {SpaceContext,type FileRef,type SpaceRequest} from "./space-context";
import {FileSpace} from "./file-space";
import {WorkbookAnalysis} from "./workbook-analysis";
import styles from "./diagnosis.module.css";

interface ShopOption {id:string;name:string;address:string;mapPin?:ShopMapPin}
type Panel={type:"library";request:SpaceRequest}|{type:"report";report:ReportPreview}|{type:"evidence";returnTo?:SpaceRequest;source?:"traffic"}|{type:"workbook"};
const evidenceHashes=new Set(["#b1-traffic","#b1-data","#b1-location","#b1-staffing","#b1-cash"]);
/** 请求类型决定资料面板标题，查看现场记录并不代表已引用。 */
const panelTitle = {
  /** 浏览当前店的资料。 */
  browse: "资料空间",
  /** 为问题选择附件。 */
  pick: "添加文件",
  /** 回看本轮现场记录。 */
  sources: "本轮依据",
  /** 保存经营者原话。 */
  note: "经营笔记",
} satisfies Record<SpaceRequest["mode"], string>;

function clearEvidenceHash(){
  if(evidenceHashes.has(window.location.hash))window.history.replaceState(window.history.state,"",window.location.pathname+window.location.search);
}

/** 记录已经打开的来源。直接替换锚点，保留当前面板的键盘焦点和会话参数。 */
function syncEvidenceSource(source:string|undefined){
  const url=new URL(window.location.href);
  if(source==="traffic")url.hash="#b1-traffic";
  else if(url.hash==="#b1-traffic")url.hash="#b1-data";
  else return;
  window.history.replaceState(window.history.state,"",url);
}

function StoreEvidence({endpoint,period,asOf,source}:{endpoint:string;period:B1Period;asOf:string;source?:"traffic"}){
  const [view,setView]=useState<B1View|null>(null),[error,setError]=useState(""),[retry,setRetry]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    fetch(endpoint+"?"+new URLSearchParams({period,asOf}),{cache:"no-store",signal:controller.signal}).then(async res=>{
      const body=await res.json();if(!res.ok)throw new Error(body.error||"暂时无法读取经营依据。");
      if(!controller.signal.aborted)setView(body);
    }).catch(e=>{if(!controller.signal.aborted)setError(e instanceof Error?e.message:"读取失败。");});
    return ()=>controller.abort();
  },[endpoint,period,asOf,retry]);
  if(error)return <p role="alert">{error} <button onClick={()=>{setError("");setRetry(n=>n+1);}}>重试</button></p>;
  return view?<EvidencePanel key={source} initialSource={source} onSourceChange={syncEvidenceSource} view={view} windowInfo={null}/>:<p role="status">正在读取经营依据…</p>;
}

type WorkspaceProps=({shop:ShopOption;allScopeKey?:never}|{shop?:never;allScopeKey:string}) & {
  shops:ShopOption[];period:B1Period;initialAsOf?:string;chatEnabled:boolean;workbookEnabled?:boolean;
  processor?: B1Processor;
};

/** 由页面提供处理方和门店范围，工作台将其传给同一份资料确认与提交表单。 */
export function B1Workspace({shop,allScopeKey,shops,period,initialAsOf,chatEnabled,workbookEnabled=false,processor}:WorkspaceProps): ReactElement {
  const identity=shop?{shopId:shop.id,shopName:shop.name,shopAddress:shop.address,mapPin:shop.mapPin}:
    {allScopeKey,shopName:"所有门店 · "+shops.length+" 家"};
  const endpoint=diagnosisEndpoint(shop?.id);
  const [scope,setScope]=useState(()=>({period,asOf:initialAsOf||new Date().toISOString()}));
  const [panel,setPanel]=useState<Panel|null>(null),[wide,setWide]=useState(false);
  const stage=useRef<HTMLDivElement>(null),trigger=useRef<HTMLElement|null>(null);
  const receiver=useRef<((items:FileRef[])=>void)|null>(null);
  const chat=useRef<DiagnosisChatHandle>(null);
  useEffect(()=>{
    const node=stage.current;if(!node)return;
    const choose=()=>setWide(node.clientWidth>=1110);
    choose();const observer=new ResizeObserver(choose);observer.observe(node);return ()=>observer.disconnect();
  },[]);
  const openPanel=useCallback((next:Panel)=>{
    const el=document.activeElement;
    if(el instanceof HTMLElement && !el.closest("[data-b1-panel]"))trigger.current=el;
    if(next.type!=="evidence")clearEvidenceHash();
    setPanel(next);
  },[]);
  const closePanel=useCallback(()=>{
    setPanel(null);
    if(panel?.type==="evidence")clearEvidenceHash();
    const original=trigger.current;requestAnimationFrame(()=>{if(original?.isConnected)original.focus({preventScroll:true});});
  },[panel?.type]);
  useEffect(()=>{
    function fromHash(event?:HashChangeEvent){
      if(!evidenceHashes.has(window.location.hash)){
        if(event?.oldURL && evidenceHashes.has(new URL(event.oldURL).hash)){
          setPanel(current=>current?.type==="evidence"?null:current);
        }
        return;
      }
      // 旧报告、回答中的链接和直接访问都使用同一面板，保留当前对话。
      openPanel({type:"evidence",source:window.location.hash==="#b1-traffic"?"traffic":undefined});
    }
    fromHash();window.addEventListener("hashchange",fromHash);return ()=>window.removeEventListener("hashchange",fromHash);
  },[openPanel]);
  const space=useMemo(()=>({
    open:(request:SpaceRequest)=>{
      const receive=receiver.current;
      openPanel({type:"library",request:request.mode==="browse"&&receive?{...request,onChoose:receive}:request});
    },
    register:(receive:(items:FileRef[])=>void)=>{receiver.current=receive;return ()=>{if(receiver.current===receive)receiver.current=null;};},
  }),[openPanel]);
  const selectScope=useCallback((nextPeriod:B1Period,asOf:string)=>{
    setScope(current=>current.period===nextPeriod && current.asOf===asOf?current:{period:nextPeriod,asOf});
  },[]);
  const changedThread=useCallback(()=>{setPanel(null);},[]);
  const openReport=useCallback((report:ReportPreview)=>openPanel({type:"report",report}),[openPanel]);
  const report=panel?.type==="report"?panel.report:null;
  const title=panel?.type==="library"?panelTitle[panel.request.mode]:report?.title||(panel?.type==="workbook"?"分析报表":"经营依据");
  const returnTo=panel?.type==="evidence"?panel.returnTo:undefined;
  return <div className={"b-workspace-page "+styles.page}>
    <MerchantPageHeader title="经营诊断">
      <ShopScopeSelect shops={shops} selected={shop?.id} action="/agents/operation-diagnosis"/>
    </MerchantPageHeader>
    <div className={styles.stage} ref={stage} data-split={wide&&!!panel}>
      <div className={styles.chatArea}><SpaceContext.Provider value={shop?space:null}><ReportPreviewContext.Provider value={shop?openReport:null}>
        <DiagnosisChat key={shop?.id??allScopeKey} chatRef={chat} {...identity} processor={processor}
          enabled={chatEnabled} period={scope.period} asOf={scope.asOf} location={null} onSelectWindow={selectScope}
          onActiveSessionChange={changedThread} onOpenWorkbook={shop&&workbookEnabled?()=>openPanel({type:"workbook"}):undefined}
          onOpenEvidence={()=>{syncEvidenceSource(undefined);openPanel({type:"evidence"});}}/>
      </ReportPreviewContext.Provider></SpaceContext.Provider></div>
      {panel&&<DetailPane wide={wide} title={title} report={!!report} onClose={closePanel}
        onBack={returnTo?()=>openPanel({type:"library",request:returnTo}):undefined}>
        {panel.type==="library"&&shop&&<FileSpace key={[panel.request.mode,panel.request.sessionId,panel.request.draftId,panel.request.turnId].join("/")}
          endpoint={endpoint} request={panel.request} onClose={closePanel}
          onOpenEvidence={panel.request.mode==="browse"?()=>openPanel({type:"evidence",returnTo:panel.request}):undefined}
          attach={panel.request.mode==="browse"&&panel.request.onChoose?items=>{panel.request.onChoose?.(items);closePanel();}:undefined}/>}
        {panel.type==="evidence"&&shop&&<StoreEvidence key={scope.period+scope.asOf} endpoint={endpoint} {...scope} source={panel.source}/>}
        {panel.type==="evidence"&&!shop&&<GroupEvidence key={scope.period+scope.asOf+panel.source} shops={shops} {...scope}
          source={panel.source} onSourceChange={syncEvidenceSource}/>}
        {panel.type==="workbook"&&shop&&workbookEnabled&&<WorkbookAnalysis shopId={shop.id} period={scope.period} asOf={scope.asOf} onSaved={detail=>{void chat.current?.openSession(detail);}}/>}
        {report&&<><div className={styles.downloads}>
          <a href={report.url+"&format=html"} target="_blank" rel="noreferrer"><ExternalLink size={15}/>新页面查看</a>
          <a href={report.url+"&format=pdf"} download><Download size={15}/>PDF</a>
          {report.excel&&<a href={report.url+"&format=xlsx"} download><FileSpreadsheet size={15}/>Excel 明细</a>}
          <a href={report.url+"&format=docx"} download><FileText size={15}/>Word</a>
        </div><iframe title={report.title} src={report.url+"&format=html"} sandbox="allow-scripts" referrerPolicy="no-referrer"/></>}
      </DetailPane>}
    </div>
  </div>;
}
