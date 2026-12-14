import { endpoint } from "@/server/a2/http";
import { readEditor,updateEditor } from "@/server/a2/editor-http";
export const runtime="nodejs";
export const dynamic="force-dynamic";
type Context={params:Promise<{id:string}>};
export function GET(req:Request,ctx:Context) {return endpoint(async()=>readEditor(req,(await ctx.params).id));}
export function POST(req:Request,ctx:Context) {return endpoint(async()=>updateEditor(req,(await ctx.params).id));}
