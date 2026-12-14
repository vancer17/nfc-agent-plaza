/** 经营诊断正文根据 Markdown 位置排版附件；所有可访问版本由本轮已授权清单提供。 */
"use client";
import {Children,createContext,isValidElement,useContext,useEffect,useState,type ReactNode} from "react";
import Markdown,{type Components} from "react-markdown";
import remarkGfm from "remark-gfm";
import {PhotoViewer,mediaEndpoint,type TurnMedia} from "./turn-media";
import {AnswerMedia,AttachmentBlock,FilePreview,InlineAttachment,type OpenedAttachment} from "./answer-attachments";
import {attachmentBlocks,isPublicArtifact,registeredPath,visibleText,type AttachmentRef,type MarkdownNode} from "./answer-layout";
import styles from "./chat.module.css";
function omitInternalLinks({legacy=false,versioned=false}:{legacy?:boolean;versioned?:boolean}={}) {
  return (tree:MarkdownNode)=>{
    const attachments=new Map<string,MarkdownNode>();
    function prune(node:MarkdownNode):void {
      if(!node.children)return;
      let internal=false;
      node.children=node.children.filter((child,index,siblings)=>{
        if(child.type==="link" && child.url?.startsWith("#artifact:")){
          const path=registeredPath(child.url);
          if((versioned||!legacy)&&path&&isPublicArtifact(path))return true;
          if(legacy && path)attachments.set(path,child);
          const before=siblings[index-1],after=siblings[index+1];
          if(before?.type==="text" && before.value){
            const stripped=before.value.replace(/(?:完整的)?(?:生成过程与核对记录|过程记录|核对记录)(?:见|在)?[：:\s]*$/u,"");
            if(stripped!==before.value){
              before.value=stripped;
              if(after?.type==="text" && after.value)after.value=after.value.replace(/^[\s]*[。.]\s*/u,"");
            }
          }
          internal=true;return false;
        }
        prune(child);
        if(child.children && !child.children.length){internal=true;return false;}
        return true;
      });
      if(internal && node.type==="paragraph" && node.children.every(child=>child.type==="text") &&
        /^[\s·、，,：:。；;()（）—–-]*$/.test(node.children.map(child=>child.value).join("")))node.children=[];
    }
    prune(tree);
    if(attachments.size)tree.children?.push({type:"paragraph",data:{hName:"details"},children:[
      {type:"paragraph",data:{hName:"summary"},children:[{type:"text",value:"历史附件"}]},
      {type:"list",children:[...attachments.values()].map(link=>({type:"listItem",children:[{type:"paragraph",children:[link]}]}))},
    ]});
  };
}
/** 主动跳过后按原始 Markdown 段落折叠较长证据；小结及其标题完整保留。 */
function collapseSkipped({enabled=false}:{enabled?:boolean}={}) {
  return (tree:MarkdownNode)=>{
    if(!enabled || !tree.children || visibleText(tree).length<320)return;
    const blocks=tree.children;
    const first=blocks.findIndex(block=>block.type==="paragraph" && visibleText(block).trim().length>=16);
    if(first<0 || blocks.slice(0,first).some(block=>block.type!=="paragraph" && block.type!=="heading" && block.type!=="thematicBreak"))return;
    const rest=blocks.slice(first+1);
    if(!rest.length || rest.map(visibleText).join("").trim().length<80)return;
    tree.children=[...blocks.slice(0,first+1),{type:"paragraph",data:{hName:"details"},children:[
      {type:"paragraph",data:{hName:"summary"},children:[{type:"text",value:"展开分析依据"}]},...rest,
    ]}];
  };
}
function safeLink(href?:string) {
  return href && (/^https?:\/\//i.test(href) || /^\/merchant(?:[/?#]|$)/.test(href) || href==="#b1-data")?href:undefined;
}
function textLabel(children:ReactNode):string {
  return Children.toArray(children).map(node=>typeof node==="string"||typeof node==="number"?String(node):
    isValidElement<{children?:ReactNode}>(node)?textLabel(node.props.children):"").join("");
}

type Address={shopId:string;sessionId?:string;turnId?:string;legacy?:boolean};
const MarkdownAddress=createContext<Address>({shopId:""});
// 组件类型在归档清单或单项状态更新期间稳定，避免图组失去选择与键盘焦点。
const elements:Components={
  section:({node,children})=>{
    const encoded=node?.properties?.["data-b1-attachments"]??node?.properties?.dataB1Attachments;
    if(typeof encoded==="string"){
      const refs=JSON.parse(encoded) as AttachmentRef[];
      return <AttachmentBlock entries={refs}/>;
    }
    return <section>{children}</section>;
  },
  img:function AnswerImage({src,alt}){
    const {turnId}=useContext(MarkdownAddress);
    const path=typeof src==="string"?registeredPath(src):undefined;
    return path&&turnId?<InlineAttachment reference={{path,label:alt||path.split("/").at(-1)!}}/>:<span>{alt}</span>;
  },
  a:function AnswerLink({href,children}){
    const {legacy,shopId,sessionId,turnId}=useContext(MarkdownAddress),path=registeredPath(href);
    if(path&&turnId)return <InlineAttachment reference={{path,label:textLabel(children)||path}}>{children}</InlineAttachment>;
    const target=path&&legacy&&sessionId?"/api/merchant/shops/"+encodeURIComponent(shopId)+"/diagnosis/chat/artifact?"+new URLSearchParams({sessionId,path}):safeLink(href);
    return target?<a href={target} target="_blank" rel="noreferrer">{children}</a>:<span>{children}</span>;
  },
};
export function Answer({text,shopId,sessionId,turnId,legacy=false,skipped=false,archiving=false,reportPaths}:Address&{
  text:string;skipped?:boolean;archiving?:boolean;reportPaths?:readonly string[];
}){
  const endpoint=mediaEndpoint(shopId);
  const url=sessionId&&turnId&&text.includes("#artifact:")?endpoint+"?"+new URLSearchParams({view:"turn-media",sessionId,turnId}):"";
  const [data,setData]=useState<{url:string;manifest?:TurnMedia;failed?:boolean}>();
  const [refresh,setRefresh]=useState(0),[opened,setOpened]=useState<OpenedAttachment>(),[retrying,setRetrying]=useState<string[]>([]);
  const [errorPaths,setErrorPaths]=useState<string[]>([]);
  useEffect(()=>{
    if(!url || archiving)return;
    const controller=new AbortController();
    fetch(url,{cache:"no-store",signal:controller.signal}).then(async r=>{if(!r.ok)throw Error();return await r.json();}).then((manifest:TurnMedia)=>{
      if(!Array.isArray(manifest.links)||!Array.isArray(manifest.gaps))throw Error();
      if(!controller.signal.aborted)setData({url,manifest});
    }).catch(()=>{if(!controller.signal.aborted)setData({url,failed:true});});
    return ()=>controller.abort();
  },[url,archiving,refresh]);
  const current=data?.url===url?data:undefined,manifest=current?.manifest;
  async function retry(path:string){
    setRetrying(old=>[...old,path]);setErrorPaths(old=>old.filter(other=>other!==path));
    try {
      const response=await fetch(endpoint,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"retry-file",sessionId,turnId,path})});
      if(!response.ok)throw Error();
      const next=await response.json() as TurnMedia;
      // 并发重查仅合并本项，较早返回的清单不能覆盖另一个已恢复的文件。
      setData(old=>{const prev=old?.url===url?old.manifest:undefined;if(!prev)return {url,manifest:next};
        return {url,manifest:{...prev,links:prev.links.map(link=>link.path===path?next.links.find(value=>value.path===path)??link:link),
          gaps:[...prev.gaps.filter(gap=>gap.path!==path),...next.gaps.filter(gap=>gap.path===path)]}};});
    }catch{setErrorPaths(old=>[...old,path]);}finally{setRetrying(old=>old.filter(other=>other!==path));}
  }

  return <AnswerMedia.Provider value={{manifest,archiving,failed:!!current?.failed,retrying,errors:errorPaths,reportPaths,
    refresh:()=>setRefresh(n=>n+1),retry,open:setOpened}}>
    <MarkdownAddress.Provider value={{shopId,sessionId,turnId,legacy}}>
      <div className={styles.markdown}><Markdown remarkPlugins={[[remarkGfm,{singleTilde:false}],[omitInternalLinks,{legacy,versioned:!!turnId}],
        [collapseSkipped,{enabled:skipped}],[attachmentBlocks,{enabled:!!turnId,ids:Object.fromEntries(manifest?.links.map(link=>[link.path,link.item?.id||link.path])??[])}]]} components={elements}>{text}</Markdown></div>
    </MarkdownAddress.Provider>
    {opened&&("file" in opened?<FilePreview key={opened.file.id} item={opened.file} onClose={()=>setOpened(undefined)}/>:
      <PhotoViewer key={opened.id} photos={opened.photos} id={opened.id} onClose={()=>setOpened(undefined)}/>)}
  </AnswerMedia.Provider>;
}
