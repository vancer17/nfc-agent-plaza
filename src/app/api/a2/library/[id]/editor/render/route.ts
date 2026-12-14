import { endpoint,identity } from "@/server/a2/http";
import { editorMovie } from "@/server/a2/editor-render";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export function GET(req:Request,ctx:{params:Promise<{id:string}>}) {return endpoint(async()=>editorMovie(req,identity(req).owner,(await ctx.params).id));}
export const HEAD=GET;
