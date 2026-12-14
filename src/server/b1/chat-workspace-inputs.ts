/** 为同一原生分析会话准备经营者选中的原件、可复核的评价样本和现场照片。 */
import "server-only";
import { extname } from "node:path";
import { parse } from "csv-parse/sync";
import type { FieldPhotoEvidence } from "@/domain/b1/field-photo";
import { ShopError } from "@/server/shops/http";
import type { WorkspaceItem } from "@/domain/b1/workspace";
import type { HistoryExchange } from "@/domain/b1/history";
import { inspectFieldPhoto,removeFieldPhoto } from "./field-photo";
import { fieldNote } from "./field-investigation";
import { prepareReviewEvidence,removeReviewEvidence } from "./reviews";
import { stageWorkspaceFile } from "./workspace-host";

interface InputScope {owner:string;shop:string;shopName:string;sessionId:string;upstream:string}
interface WorkspaceFile {item:WorkspaceItem;bytes:Buffer}

function isReviewExport(file:WorkspaceFile) {
  if (extname(file.item.title).toLowerCase()!==".csv" || file.bytes.length>1024*1024) return false;
  try {
    const [header]=parse(file.bytes,{bom:true,to:1,skip_empty_lines:true,max_record_size:32768}) as string[][];
    return header?.some(label=>/^(评价内容|评论内容|评价原文|评价正文|review_text|rate_text)$/i.test(label.trim()))===true;
  } catch {return false;}
}

/** 上游执行失败时，撤销尚未随聊天历史提交的派生识别记录。已上传原件由资料空间管理。 */
export async function prepareWorkspaceInput(file:WorkspaceFile,scope:InputScope,question:string,exchange:HistoryExchange,
  rollback:(dispose:()=>void)=>void,signal:AbortSignal):Promise<string> {
  const {item,bytes}=file;
  const source=new File([new Uint8Array(bytes)],item.title,{type:item.mime});
  if (item.mime.startsWith("image/")) {
    let evidence:FieldPhotoEvidence;
    try {
      evidence=await inspectFieldPhoto(scope,source,question,signal);
      const photoId=evidence.photoId;
      rollback(()=>removeFieldPhoto(scope,photoId));
    } catch(error) {
      signal.throwIfAborted();
      if (!(error instanceof ShopError) || ![413,415,422,429,503].includes(error.status)) throw error;
      evidence={kind:"photo",photoId:item.id,url:item.url,uploadedAt:item.updatedAt,status:"unavailable",
        observations:[],visibleText:[],limitations:["《"+item.title+"》的原件已保存，本次未能读取画面。"+error.message]};
    }
    (exchange.fieldEvidence??=[]).push(evidence);
    return fieldNote(evidence)+"\n对应的资料空间原件："+JSON.stringify({id:item.id,title:item.title});
  }
  if (isReviewExport(file)) {
    const reviewScope={owner:scope.owner,shop:scope.shop,session:scope.sessionId,shopName:scope.shopName};
    const prepared=await prepareReviewEvidence(source,reviewScope);
    rollback(()=>removeReviewEvidence(reviewScope,prepared.evidence.datasetId));
    const path=await stageWorkspaceFile(scope.upstream,{...item,title:"评价样本.csv",mime:"text/csv"},Buffer.from(prepared.csv),signal);
    (exchange.fieldEvidence??=[]).push(prepared.evidence);
    return prepared.note+"\n"+JSON.stringify({原始文件:item.title,本店规范化样本:path});
  }
  const path=await stageWorkspaceFile(scope.upstream,item,bytes,signal);
  return JSON.stringify({资料:item.title,类型:item.mime,原生相对路径:path,资料版本:item.version})+
    (/\.xlsx$/i.test(item.title)?"。这是完整工作簿。请先核对工作表目录，再实际读取与问题相关的工作表。":"");
}

/** 只登记正文明确引用的可读文件。提交了材料并不自动构成报告依据。 */
export function citedWorkspacePaths(text:string):string[] {
  const paths=new Set<string>();
  for (const hit of text.matchAll(/\]\(<?#artifact:([^) >\s]+)>?\)/g)) {
    try {
      const path=decodeURIComponent(hit[1]);
      if(path.length<=1024 && !/[\\:\p{Cc}]/u.test(path) && path.split("/").every(p=>p&&p!=="."&&p!=="..")) paths.add(path);
    } catch { /* 不完整的链接不会成为来源。 */ }
  }
  return [...paths];
}
