import { endpoint } from "@/server/a2/http";
import { duplicateEditor } from "@/server/a2/editor-http";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export function POST(req:Request,ctx:{params:Promise<{id:string}>}) {return endpoint(async()=>duplicateEditor(req,(await ctx.params).id));}
