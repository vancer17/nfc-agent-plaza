/** B1 诊断历史和当前会话的导航，按聊天可用宽度切换抽屉。 */
"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { Archive, ArchiveRestore, ChevronLeft, Ellipsis, FileSpreadsheet, History, FolderOpen, PanelLeft, PanelLeftClose, Pencil, Pin, PinOff, SquarePen, ChartNoAxesCombined, Trash2, X } from "lucide-react";
import type { HistoryItem } from "@/domain/b1/history";
import styles from "./chat.module.css";
import nav from "./session-navigation.module.css";

export type HistoryAction = "pin"|"unpin"|"rename"|"archive"|"restore"|"delete";
const dateFormat = new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",month:"short",day:"numeric"});
const timeFormat = new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const calendarDay = new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"});
const statusLabel:Partial<Record<HistoryItem["status"],string>> = {
  waiting:"待你补充",running:"正在分析",interrupted:"已中断",expired:"补数已超时",
};

/** 复用会话目录和真实资料操作，窄屏选择入口后先释放抽屉焦点。 */
export function SessionNavigation({items,active,archived,loading,error,onSelect,onNew,onRetry,onArchiveView,onManage,children,allShops=false,onLibrary,onWorkbook}:{
  items:HistoryItem[];active?:string;archived:boolean;loading:boolean;error:string;allShops?:boolean;
  onSelect:(id:string)=>void;onNew:()=>void;onRetry:()=>void;onArchiveView:(archived:boolean)=>void;
  onManage:(item:HistoryItem,action:HistoryAction,title?:string)=>Promise<void>;
  onLibrary?:()=>void;onWorkbook?:()=>void;
  children:(toggle:()=>void,visible:boolean,narrow:boolean)=>React.ReactNode;
}): ReactElement {
  const [expanded,setExpanded]=useState(true);
  const [narrow,setNarrow]=useState(false);
  const [open,setOpen]=useState(false);
  const [menu,setMenu]=useState<{id:string;anchor:HTMLButtonElement}|null>(null);
  const [edit,setEdit]=useState<{item:HistoryItem;action:"rename"|"delete"}|null>(null);
  const [name,setName]=useState("");
  const [actionError,setActionError]=useState("");
  const [working,setWorking]=useState(false);
  const workingRef=useRef(false);
  const root=useRef<HTMLDivElement>(null),drawer=useRef<HTMLDialogElement>(null),dialog=useRef<HTMLDialogElement>(null);
  const nameInput=useRef<HTMLInputElement>(null),menuNode=useRef<HTMLDivElement>(null);
  const returnFocus=useRef<HTMLButtonElement|null>(null);
  const listAction=useRef<HTMLButtonElement>(null);
  const id=useId();
  const now=new Date();
  useEffect(()=>{
    const node=root.current;
    if(!node || typeof ResizeObserver==="undefined")return;
    const observer=new ResizeObserver(entries=>setNarrow(entries[0].contentRect.width<740));
    observer.observe(node);return ()=>observer.disconnect();
  },[]);
  useEffect(()=>{
    const node=drawer.current;if(!node)return;
    if(narrow&&open&&!node.open)node.showModal();
    if((!narrow||!open)&&node.open)node.close();
  },[narrow,open]);
  useLayoutEffect(()=>{
    const node=menuNode.current;if(!node||!menu)return;
    const anchor=menu.anchor;
    const place=()=>{
      if(!anchor.isConnected){setMenu(null);return;}
      const rect=anchor.getBoundingClientRect(),box=node.getBoundingClientRect();
      node.style.left=Math.max(8,Math.min(rect.right-box.width,window.innerWidth-box.width-8))+"px";
      const below=rect.bottom+4;
      node.style.top=Math.max(8,below+box.height+8>window.innerHeight?rect.top-box.height-4:below)+"px";
    };
    place();node.querySelector("button")?.focus();
    const outside=(event:PointerEvent)=>{if(event.target instanceof Node&&!node.contains(event.target)&&!anchor.contains(event.target))setMenu(null);};
    const close=()=>setMenu(null);
    document.addEventListener("pointerdown",outside);
    window.addEventListener("resize",close);
    document.addEventListener("scroll",close,true);
    return ()=>{document.removeEventListener("pointerdown",outside);window.removeEventListener("resize",close);document.removeEventListener("scroll",close,true);};
  },[menu]);
  useEffect(()=>{
    const node=dialog.current;if(!edit||!node)return;
    node.showModal();
    if(edit.action==="rename")nameInput.current?.select();
    return ()=>{node.close();};
  },[edit]);

  const focusBack=()=>requestAnimationFrame(()=>{
    if(menuNode.current || dialog.current?.open)return;
    const target=returnFocus.current;
    if(target?.isConnected)target.focus();else listAction.current?.focus();
  });
  function closeEdit(){
    if(workingRef.current)return;
    setEdit(null);setActionError("");focusBack();
  }
  async function perform(item:HistoryItem,action:HistoryAction,title?:string){
    if(workingRef.current)return;
    workingRef.current=true;setWorking(true);setActionError("");setMenu(null);
    try{await onManage(item,action,title);setEdit(null);focusBack();}
    catch(cause){setActionError(cause instanceof Error?cause.message:"操作未成功，请重试。");}
    finally{workingRef.current=false;setWorking(false);}
  }
  function action(item:HistoryItem,which:HistoryAction){
    setMenu(null);setActionError("");
    if(which==="rename"||which==="delete"){setName(item.title);setEdit({item,action:which});}
    else void perform(item,which);
  }
  const toggle=()=>{setMenu(null);if(narrow)setOpen(!open);else setExpanded(!expanded);};
  const changeView=()=>{setMenu(null);setActionError("");onArchiveView(!archived);};
  const recent=(item:HistoryItem)=>calendarDay.format(new Date(item.updatedAt))===calendarDay.format(now);
  /** 今天之前的六个本地日期与今天组成七天的历史组。 */
  const thisWeek = (row: HistoryItem): boolean => {
    const past = new Date(row.updatedAt);
    return calendarDay.format(past) >= calendarDay.format(new Date(now.getTime() - 6 * 86400_000));
  };
  /** 从侧栏进入对话或资料时避免同时打开两个模态框。 */
  function leaveDrawer(action: () => void): void {
    setMenu(null);
    if (drawer.current?.open) drawer.current.close();
    setOpen(false);
    action();
  }
  const shown=items.filter(item=>Boolean(item.archivedAt)===archived);
  const groups:[string,HistoryItem[]][]=archived?[["",shown]]:[
    ["已置顶",shown.filter(x=>x.pinnedAt).sort((a,b)=>b.pinnedAt!.localeCompare(a.pinnedAt!))],
    ["今天", shown.filter(
      /** 今天的新对话与置顶组互斥。 */
      (row: HistoryItem): boolean => !row.pinnedAt && recent(row),
    )],
    ["最近 7 天",shown.filter(
      /** 最近六天未置顶的旧会话。 */
      (row: HistoryItem): boolean => !row.pinnedAt && !recent(row) && thisWeek(row),
    )],
    ["更早",shown.filter(
      /** 已在本周之前的其余会话。 */
      (row: HistoryItem): boolean => !row.pinnedAt && !thisWeek(row),
    )],
  ];
  const item=menu&&shown.find(row=>row.id===menu.id);
  const listName=allShops?"跨店会话":"本店会话";
  const list=<>
    <div className={styles.listHead}><span>{archived?"已归档会话":"诊断会话"}</span><button type="button" aria-label="收起会话列表" onClick={toggle}>{narrow?<X size={20}/>:<PanelLeftClose size={20}/>}</button></div>
    <button className={styles.start} type="button" onClick={
      /** 新建会话沿用工作台当前业务范围。 */
      (): void => leaveDrawer(onNew)
    }><SquarePen size={18}/>新建诊断</button>
    {onLibrary && <button className={styles.start} type="button" aria-haspopup="dialog" onClick={
      /** 从会话侧栏打开该会话的资料目录。 */
      (): void => leaveDrawer(onLibrary)
    }><FolderOpen size={18}/>资料空间</button>}
    {onWorkbook && <button className={styles.start} type="button" aria-haspopup="dialog" onClick={
      /** 保留单表分析的独立业务入口。 */
      (): void => leaveDrawer(onWorkbook)
    }><ChartNoAxesCombined size={18}/>分析报表</button>}
    <div className={styles.listItems} aria-label="历史诊断">
      {!shown.length&&!error&&<p className={styles.noHistory}>{loading?"正在读取会话…":archived?"暂无已归档的会话。":"暂无历史会话。"}</p>}
      {error&&<p className={styles.historyError}>{error} <button type="button" onClick={onRetry}>重试</button></p>}
      {actionError&&!edit&&<p className={styles.historyError} role="alert">{actionError}</p>}
      {groups.map(([label,rows])=>rows.length>0&&<div key={label}>{label&&<p className={styles.listGroup}>{label}</p>}{rows.map(row=>{
        return <div key={row.id} className={nav.row} data-selected={row.id===active}>
          <button type="button" title={row.title} className={styles.sessionRow} aria-current={row.id===active?"page":undefined}
            onClick={()=>{setMenu(null);setOpen(false);onSelect(row.id);}}>
            {row.kind==="workbook" && <FileSpreadsheet size={15} aria-hidden/>}<span><strong>{row.title}</strong><small className={!statusLabel[row.status] && row.kind!=="workbook" ? styles.srOnly : undefined}>
              <time dateTime={row.updatedAt}>{(recent(row)?timeFormat:dateFormat).format(new Date(row.updatedAt))}</time>
              {row.kind==="workbook"&&<> · <span className={nav.fileName} title={row.fileName}>{row.fileName||"报表分析"}</span></>}
              {statusLabel[row.status]&&<em data-waiting={row.status==="waiting"}> · {statusLabel[row.status]}</em>}
            </small></span>
          </button>
          <button type="button" className={nav.more} aria-haspopup="menu" aria-expanded={menu?.id===row.id} disabled={working}
            aria-label={"管理会话："+row.title} onClick={e=>{returnFocus.current=e.currentTarget;setMenu(menu?.id===row.id?null:{id:row.id,anchor:e.currentTarget});}}>
            <Ellipsis size={16} aria-hidden/></button>
        </div>;
      })}</div>)}
    </div>
    <button ref={listAction} type="button" className={nav.archiveView} onClick={changeView}>{archived?<ChevronLeft size={15}/>:<Archive size={15}/>}
      {archived?"返回会话列表":"已归档"}</button>
    </>;
  const button=(which:HistoryAction,label:string,Icon:typeof Pin)=><button role="menuitem" type="button" className={which==="delete"?nav.danger:undefined}
    onClick={()=>{if(item)action(item,which);}}><Icon size={15} aria-hidden/>{label}</button>;
  const stopDelete=edit?.item.status==="running"||edit?.item.status==="waiting";
  return <div className={styles.chatFrame} ref={root}>
    {!narrow&&expanded&&<nav className={styles.history} aria-label={listName}>{list}</nav>}
    {narrow&&<dialog ref={drawer} className={styles.historyDrawer} aria-label={listName} onClose={()=>{setMenu(null);setOpen(false);}}
      onClick={e=>{if(e.target===drawer.current)drawer.current?.close();}}><nav>{list}</nav></dialog>}
    {menu&&item&&createPortal(<div className={nav.menu} role="menu" aria-label="会话操作" ref={menuNode}
      onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))setMenu(null);}}
      onKeyDown={e=>{
        const choices=Array.from(e.currentTarget.querySelectorAll("button"));
        if(e.key==="Escape"){e.preventDefault();e.stopPropagation();setMenu(null);menu.anchor.focus();return;}
        const i=choices.indexOf(document.activeElement as HTMLButtonElement);
        const target=e.key==="ArrowDown"?(i+1)%choices.length:e.key==="ArrowUp"?(i-1+choices.length)%choices.length:e.key==="Home"?0:e.key==="End"?choices.length-1:-1;
        if(target>=0){e.preventDefault();choices[target]?.focus();}
      }}>
      {!archived&&(item.pinnedAt?button("unpin","取消置顶",PinOff):button("pin","置顶",Pin))}
      {button("rename","重命名",Pencil)}
      {archived?button("restore","恢复到会话列表",ArchiveRestore):button("archive","归档",Archive)}
      {button("delete","删除",Trash2)}
    </div>,narrow&&drawer.current?.open?drawer.current:document.body)}
    {edit&&<dialog ref={dialog} className={nav.dialog} aria-labelledby={id} onCancel={e=>{e.preventDefault();closeEdit();}}>
      <form onSubmit={e=>{e.preventDefault();if(edit.action==="delete"||name.trim())void perform(edit.item,edit.action,name.trim());}}>
        <h2 id={id}>{edit.action==="rename"?"重命名会话":"删除会话？"}</h2>
        {edit.action==="rename"?<label>会话名称<input ref={nameInput} value={name} maxLength={72} required disabled={working}
          onChange={e=>setName(e.target.value)}/></label>:<p>删除后将无法再打开「{edit.item.title}」{allShops?"。":"及其专属附件和报告。已保存到门店资料的数据会保留。"}
          {stopDelete&&(allShops?"当前分析也会结束。":"当前分析或待补请求也会结束。")}</p>}
        {actionError&&<p className={nav.danger} role="alert">{actionError}</p>}
        <div className={nav.actions}><button type="button" autoFocus={edit.action==="delete"} disabled={working} onClick={closeEdit}>取消</button>
          <button type="submit" className={edit.action==="delete"?nav.deleteButton:nav.primary} disabled={working||(edit.action==="rename"&&!name.trim())}>
            {working?"正在保存…":edit.action==="rename"?"保存":stopDelete?"停止并删除":"删除会话"}</button></div>
      </form>
    </dialog>}
    {children(toggle,narrow?open:expanded,narrow)}
  </div>;
}
/** 诊断历史使用时钟图标，与顶栏的工作台菜单区分。 */
export function HistoryButton({onClick, expanded, narrow}: {onClick:()=>void; expanded:boolean; narrow:boolean}): ReactElement {
  return <button className={styles.historyButton} type="button" onClick={onClick}
    aria-expanded={expanded} aria-label="会话列表" title="诊断会话">
    {narrow ? <History size={20}/> : <PanelLeft size={20}/>}
  </button>;
}
