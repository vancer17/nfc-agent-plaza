/** 经营诊断正文按 Markdown 原样排版；文件链接只映射到本轮已授权的预览与下载。 */
"use client";
import {Children,createContext,isValidElement,useContext,useEffect,useState,type ReactNode} from "react";
import Markdown,{type Components} from "react-markdown";
import remarkGfm from "remark-gfm";
import {PhotoViewer,mediaEndpoint,type TurnMedia} from "./turn-media";
import {AnswerMedia,FilePreview,InlineAttachment,type OpenedAttachment} from "./answer-attachments";
import {isPublicArtifact,registeredPath} from "./answer-layout";
import styles from "./chat.module.css";
function safeLink(href?:string) {
  return href && (/^https?:\/\//i.test(href) || /^\/merchant(?:[/?#]|$)/.test(href) || href==="#b1-data" || href==="#b1-traffic")?href:undefined;
}
function textLabel(children:ReactNode):string {
  return Children.toArray(children).map(node=>typeof node==="string"||typeof node==="number"?String(node):
    isValidElement<{children?:ReactNode}>(node)?textLabel(node.props.children):"").join("");
}

type Address={shopId?:string;sessionId?:string;turnId?:string;legacy?:boolean};
const MarkdownAddress=createContext<Address>({shopId:""});
// 组件类型保持稳定，避免链接和预览在状态更新期间重新挂载。
const elements:Components={
  img:function AnswerImage({src,alt}){
    const {turnId}=useContext(MarkdownAddress);
    const path=typeof src==="string"?registeredPath(src):undefined;
    return path&&isPublicArtifact(path)&&turnId?<InlineAttachment reference={{path,label:alt||path.split("/").at(-1)!}}/>:<span>{alt}</span>;
  },
  a:function AnswerLink({href,children}){
    const {legacy,shopId,sessionId,turnId}=useContext(MarkdownAddress),path=registeredPath(href);
    if(path){
      if(!isPublicArtifact(path))return <span>{children}</span>;
      if(shopId&&turnId)return <InlineAttachment reference={{path,label:textLabel(children)||path}}>{children}</InlineAttachment>;
      const legacyTarget=legacy&&shopId&&sessionId?"/api/merchant/shops/"+encodeURIComponent(shopId)+"/diagnosis/chat/artifact?"+new URLSearchParams({sessionId,path}):undefined;
      return legacyTarget?<a href={legacyTarget} target="_blank" rel="noreferrer">{children}</a>:<span>{children}</span>;
    }
    const target=safeLink(href);
    if(target==="#b1-data" || target==="#b1-traffic")return <a href={target}>{children}</a>;
    return target?<a href={target} target="_blank" rel="noreferrer">{children}</a>:<span>{children}</span>;
  },
};
export function Answer({text,shopId,sessionId,turnId,legacy=false,archiving=false}:Address&{
  text:string;archiving?:boolean;
}){
  const endpoint=shopId?mediaEndpoint(shopId):"";
  const url=endpoint&&sessionId&&turnId&&text.includes("#artifact:")?endpoint+"?"+new URLSearchParams({view:"turn-media",sessionId,turnId}):"";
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

  return <AnswerMedia.Provider value={{manifest,archiving,failed:!!current?.failed,retrying,errors:errorPaths,
    refresh:()=>setRefresh(n=>n+1),retry,open:setOpened}}>
    <MarkdownAddress.Provider value={{shopId,sessionId,turnId,legacy}}>
      <div className={styles.markdown}><Markdown remarkPlugins={[[remarkGfm,{singleTilde:false}]]} components={elements}>{text}</Markdown></div>
    </MarkdownAddress.Provider>
    {opened&&("file" in opened?<FilePreview key={opened.file.id} item={opened.file} onClose={()=>setOpened(undefined)}/>:
      <PhotoViewer key={opened.id} photos={opened.photos} id={opened.id} onClose={()=>setOpened(undefined)}/>)}
  </AnswerMedia.Provider>;
}
