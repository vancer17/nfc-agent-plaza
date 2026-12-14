import { endpoint,identity } from "@/server/a2/http";
import { exportWork } from "@/server/a2/export-work";
import { isNativeRecord } from "@/server/a2/editor-project";
import { editorMovie } from "@/server/a2/editor-render";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export function GET(req:Request,ctx:{params:Promise<{id:string}>}) {
  return endpoint(async()=>{
    const owner=identity(req).owner,id=(await ctx.params).id;
    const cardId=new URL(req.url).searchParams.get("cardId");
    return isNativeRecord(owner,id,cardId)?editorMovie(req,owner,id):exportWork(owner,id,cardId);
  });
}
