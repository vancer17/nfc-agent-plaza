/** 经营资料目录、版本预览、原件上传和显式门店归档。 */
import { z } from "zod";
import { readShopJson,sameShopOrigin,shopEndpoint,shopIdentity,ShopError } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";
import { downloadName } from "@/server/b1/report-files";
import { uploadedForm } from "@/server/b1/workbook";
import { restoreHistoricalWorkspace,workspaceTurn,turnMedia } from "@/server/b1/workspace-artifacts";
import { previewWorkspace } from "@/server/b1/workspace-preview";
import { getWorkspaceAttachments,getWorkspaceItem,listWorkspace,saveWorkspaceUpload,shareWorkspaceItem,workspaceFileLimit } from "@/server/b1/workspace-store";

export const runtime="nodejs";
export const dynamic="force-dynamic";
type Context={params:Promise<{id:string}>};
const ids={sessionId:z.uuid().optional(),draftId:z.uuid().optional(),via:z.uuid().optional()};
const identity=z.object(ids);
function readContext(params:URLSearchParams|FormData){
  return identity.parse(Object.fromEntries(Object.keys(ids).filter(key=>params.has(key)).map(key=>[key,params.get(key)])));
}
async function who(request:Request,context:Context) {
  const shop=(await context.params).id;
  const { owner } = shopIdentity(request, "diagnosis.view", shop);
  requireOwnedShop(owner,shop);
  return {owner,shop};
}
export function GET(request:Request,context:Context){
  return shopEndpoint(async()=>{
    const {owner,shop}=await who(request,context);
    const params=new URL(request.url).searchParams,ctx=readContext(params),id=params.get("id");
    if (!id && params.get("view")==="input-files"){
      const requested=z.array(z.uuid()).min(1).max(8).parse((params.get("ids")??"").split(","));
      const items=requested.flatMap(fileId=>{
        try{return [getWorkspaceItem(owner,shop,ctx,fileId)];}
        catch(error){if(error instanceof ShopError && error.status===404)return [];throw error;}
      });
      return Response.json({items});
    }
    if (!id && params.get("view")==="turn-media"){
      const sessionId=z.uuid().parse(ctx.sessionId),turnId=z.string().regex(/^[\w-]{1,160}$/).parse(params.get("turnId"));
      await restoreHistoricalWorkspace(owner,shop,sessionId,turnId,request.signal,{skipRecordedGaps:true})
        .catch(error=>{if(request.signal.aborted)throw error;});
      return Response.json(turnMedia(owner,shop,sessionId,turnId));
    }
    if (!id) {
      const turnId=params.get("turnId");
      let notice:string|undefined;
      if (ctx.sessionId && params.get("scope")!=="shop"){
        try{await restoreHistoricalWorkspace(owner,shop,ctx.sessionId,turnId,request.signal);}
        catch(error){
          if(request.signal.aborted)throw error;
          notice="部分历史原生资料暂时无法读取，已保存的资料仍可打开。";
        }
      }
      if(turnId){
        if(!ctx.sessionId || !/^[\w-]{1,160}$/.test(turnId))throw new ShopError(422,"请指定有效的会话和轮次。");
        return Response.json({...workspaceTurn(owner,shop,ctx.sessionId,turnId),...(notice?{notice}:{})});
      }
      const scope=z.enum(["all","session","shop"]).parse(params.get("scope")??"all");
      return Response.json({items:listWorkspace(owner,shop,ctx,scope,params.get("q")??""),notice});
    }
    if(!z.uuid().safeParse(id).success)throw new ShopError(400,"资料编号无效。");
    const format=z.enum(["meta","download","preview"]).parse(params.get("format")??"meta");
    if(format==="meta")return Response.json({item:getWorkspaceItem(owner,shop,ctx,id)});
    const {item,bytes}=getWorkspaceAttachments(owner,shop,ctx,[id])[0];
    if(format==="preview")return previewWorkspace(item,bytes);
    return new Response(new Uint8Array(bytes),{headers:{"Content-Type":item.mime,"Content-Disposition":downloadName(item.title),
      "Content-Security-Policy":"sandbox","Referrer-Policy":"no-referrer"}});
  });
}
export function POST(request:Request,context:Context){
  return shopEndpoint(async()=>{
    sameShopOrigin(request);
    const {owner,shop}=await who(request,context);
    const form=await uploadedForm(request,workspaceFileLimit+65536),file=form.get("file");
    if(!(file instanceof File))throw new ShopError(422,"请选择文件。");
    const scope=z.enum(["session","shop"]).parse(form.get("scope")??"session");
    return Response.json({item:await saveWorkspaceUpload(owner,shop,readContext(form),file,scope,String(form.get("requestId")??""))},{status:201});
  });
}
export function PATCH(request:Request,context:Context){
  return shopEndpoint(async()=>{
    sameShopOrigin(request);
    const {owner,shop}=await who(request,context);
    const command=await readShopJson(request);
    const retry=z.object({action:z.literal("retry-file"),sessionId:z.uuid(),turnId:z.string().regex(/^[\w-]{1,160}$/),path:z.string().min(1).max(1024)}).strict().safeParse(command);
    if(retry.success){
      const {sessionId,turnId,path}=retry.data;
      const media=turnMedia(owner,shop,sessionId,turnId);
      if(!media.gaps.some(gap=>gap.path===path))return Response.json(media);
      await restoreHistoricalWorkspace(owner,shop,sessionId,turnId,request.signal,{retryPath:path});
      return Response.json(turnMedia(owner,shop,sessionId,turnId));
    }
    const body=z.object({...ids,id:z.uuid(),action:z.literal("share")}).strict().parse(command);
    return Response.json({item:shareWorkspaceItem(owner,shop,body,body.id)});
  });
}
