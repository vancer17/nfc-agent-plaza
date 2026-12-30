/** 按所选门店范围恢复经营诊断，资料空间限单店使用。 */
"use client";

import {useCallback,useEffect,useMemo,useRef,useState,useSyncExternalStore,type ReactElement} from "react";
import type { B1Processor } from "@/domain/b1/chat";
import {Download,ExternalLink,FileSpreadsheet,FileText} from "lucide-react";
import type {ShopMapPin} from "@/domain/shops";
import type {B1Period} from "@/domain/b1/diagnosis";
import {MerchantPageHeader} from "@/components/merchant-dashboard/page-header";
import {ShopScopeSelect} from "@/components/merchant-dashboard/shop-scope-select";
import {DiagnosisChat} from "./chat";
import {diagnosisEndpoint} from "./diagnosis-scope";
import {DetailPane,ReportPreviewContext,type ReportPreview} from "./detail-pane";
import {SpaceContext,type FileRef,type SpaceRequest} from "./space-context";
import {FileSpace} from "./file-space";
import styles from "./diagnosis.module.css";

interface ShopOption {id:string;name:string;address:string;mapPin?:ShopMapPin}
type Panel={type:"library";request:SpaceRequest}|{type:"report";report:ReportPreview};
const evidenceHashes=new Set(["#b1-traffic","#b1-data","#b1-location","#b1-staffing","#b1-cash"]);
/** 请求类型决定资料面板标题，查看现场记录并不代表已引用。 */
const panelTitle = {
  /** 浏览当前店的资料。 */
  browse: "资料空间",
  /** 为问题选择附件。 */
  pick: "从资料空间添加",
  /** 回看本轮现场记录。 */
  sources: "现场记录",
  /** 保存经营者原话。 */
  note: "经营笔记",
} satisfies Record<SpaceRequest["mode"], string>;

const compactFiles = "(max-width: 700px), (pointer: coarse)";
/** 手机横屏沿用触屏入口，桌面缩窗时菜单和选择器同时更新。 */
function watchPickerSize(update: () => void): () => void {
  const media = window.matchMedia?.(compactFiles);
  media?.addEventListener("change", update);
  /** 离开工作台后取消本页的尺寸监听。 */
  return (): void => media?.removeEventListener("change", update);
}

type WorkspaceProps=({shop:ShopOption;allScopeKey?:never}|{shop?:never;allScopeKey:string}) & {
  shops:ShopOption[];period:B1Period;initialAsOf?:string;chatEnabled:boolean;
  processor?: B1Processor;
};

/** 由页面提供处理方和门店范围，工作台将其传给同一份资料确认与提交表单。 */
export function B1Workspace({shop,allScopeKey,shops,period,initialAsOf,chatEnabled,processor}:WorkspaceProps): ReactElement {
  const identity=shop?{shopId:shop.id,shopName:shop.name,shopAddress:shop.address,mapPin:shop.mapPin}:
    {allScopeKey,shopName:"所有门店 · "+shops.length+" 家"};
  const endpoint=diagnosisEndpoint(shop?.id);
  const [scope,setScope]=useState(()=>({period,asOf:initialAsOf||new Date().toISOString()}));
  const [panel,setPanel]=useState<Panel|null>(null),[wide,setWide]=useState(false);
  const compact = useSyncExternalStore(watchPickerSize,
    /** 按实际视口及主指针选择文件入口。 */
    (): boolean => window.matchMedia?.(compactFiles).matches ?? false,
    /** 首次水合前不依赖设备信息。 */
    (): boolean => false,
  );
  const stage=useRef<HTMLDivElement>(null),trigger=useRef<HTMLElement|null>(null);
  const receiver=useRef<((items:FileRef[])=>void)|null>(null);
  useEffect(()=>{
    const node=stage.current;if(!node)return;
    const choose=()=>setWide(node.clientWidth>=1110);
    choose();const observer=new ResizeObserver(choose);observer.observe(node);return ()=>observer.disconnect();
  },[]);
  const openPanel=useCallback((next:Panel)=>{
    const el=document.activeElement;
    if(el instanceof HTMLElement && !el.closest("[data-b1-panel]"))trigger.current=el;
    setPanel(next);
  },[]);
  const closePanel=useCallback(()=>{
    setPanel(null);
    const original=trigger.current;requestAnimationFrame(()=>{if(original?.isConnected)original.focus({preventScroll:true});});
  },[]);
  useEffect(
    /** 旧核对链接不再发起新的门店查询，保留原会话、时间窗与草稿。 */
    (): (() => void) => {
      /** 仅移除已经退役的锚点，保留轮次定位。 */
      function clearOldLink(): void {
        if (evidenceHashes.has(location.hash)) {
          window.history.replaceState(window.history.state, "", location.pathname + location.search);
        }
      }
      clearOldLink();
      window.addEventListener("hashchange", clearOldLink);
      /** 其他工作台页面自行处理其锚点。 */
      return (): void => window.removeEventListener("hashchange", clearOldLink);
    }, [],
  );
  useEffect(
    /** 手机软键盘通常只收缩可视视口。仅在本页的编辑框获得焦点时限制 B1 自己的高度。 */
    (): (() => void) | undefined => {
      const view = window.visualViewport;
      const page = stage.current?.parentElement;
      if (!view || !page) return;
      /** 沿用工作台顶栏，浏览器放大时交给原生平移。 */
      function fit(): void {
        if (!view || !page) return;
        const editing = page.contains(document.activeElement) && document.activeElement?.matches("textarea,input");
        if (!editing || view.scale !== 1 || view.height >= window.innerHeight - 1) {
          page.style.removeProperty("--b1-available");
          page.style.removeProperty("--b1-visible-height");
          page.style.removeProperty("--b1-visible-top");
          return;
        }
        page.style.setProperty("--b1-visible-height", view.height + "px");
        page.style.setProperty("--b1-visible-top", view.offsetTop + "px");
        const top = page.getBoundingClientRect().top;
        page.style.setProperty("--b1-available", Math.max(1, view.height + view.offsetTop - top) + "px");
      }
      view.addEventListener("resize", fit);
      view.addEventListener("scroll", fit);
      page.addEventListener("focusin", fit);
      page.addEventListener("focusout", fit);
      /** 离开 B1 后释放软键盘及视口事件。 */
      return (): void => {
        view.removeEventListener("resize", fit);
        view.removeEventListener("scroll", fit);
        page.removeEventListener("focusin", fit);
        page.removeEventListener("focusout", fit);
      };
    }, [],
  );
  const space=useMemo(()=>({
    compact,
    open:(request:SpaceRequest)=>{
      const receive=receiver.current;
      openPanel({type:"library",request:request.mode==="browse"&&receive?{...request,onChoose:receive}:request});
    },
    register:(receive:(items:FileRef[])=>void)=>{receiver.current=receive;return ()=>{if(receiver.current===receive)receiver.current=null;};},
  }),[openPanel,compact]);
  const selectScope=useCallback((nextPeriod:B1Period,asOf:string)=>{
    setScope(current=>current.period===nextPeriod && current.asOf===asOf?current:{period:nextPeriod,asOf});
  },[]);
  const changedThread = useCallback(
    /** 旧会话的资料面板不能跟随新会话。 */
    (): void => setPanel(null), [],
  );
  const openReport=useCallback((report:ReportPreview)=>openPanel({type:"report",report}),[openPanel]);
  const report=panel?.type==="report"?panel.report:null;
  const picking = panel?.type === "library" && panel.request.mode === "pick";
  const split = wide && !picking;
  const title = picking && compact ? "添加文件" : panel?.type === "library" ? panelTitle[panel.request.mode] : report?.title ?? "";
  return <div className={"b-workspace-page "+styles.page}>
    <MerchantPageHeader title="经营诊断">
      <ShopScopeSelect shops={shops} selected={shop?.id} action="/agents/operation-diagnosis"/>
    </MerchantPageHeader>
    <div className={styles.stage} ref={stage} data-split={split&&!!panel}>
      <div className={styles.chatArea}><SpaceContext.Provider value={shop?space:null}><ReportPreviewContext.Provider value={shop?openReport:null}>
        <DiagnosisChat key={shop?.id??allScopeKey} {...identity} processor={processor}
          enabled={chatEnabled} period={scope.period} asOf={scope.asOf} location={null} onSelectWindow={selectScope}
          onActiveSessionChange={changedThread}/>
      </ReportPreviewContext.Provider></SpaceContext.Provider></div>
      {panel&&<DetailPane wide={split} title={title} report={!!report} onClose={closePanel}
        picker={picking ? compact ? "compact" : "desktop" : undefined}>
        {panel.type==="library"&&shop&&<FileSpace key={[panel.request.mode,panel.request.sessionId,panel.request.draftId,panel.request.turnId].join("/")}
          endpoint={endpoint} request={panel.request} onClose={closePanel} compact={compact}
          attach={panel.request.mode==="browse"&&panel.request.onChoose?items=>{panel.request.onChoose?.(items);closePanel();}:undefined}/>}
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
