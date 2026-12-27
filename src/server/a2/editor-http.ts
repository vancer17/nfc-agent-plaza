import { z } from "zod";
import { occOperationSchema } from "@/domain/a2/occ";
import { A2Error, boundedBody, identity, sameOrigin } from "./http";
import { applyEdits, checkVersion, copyEditor, loadEditor, renameEditor } from "./editor-project";
import { planEdits, selectionSchema } from "./edit-intent";
import { requireContentCard } from "./entry-scope";
const version=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const name=z.string().trim().min(1).max(64);
const edit=z.union([
  z.strictObject({version,operations:z.array(occOperationSchema).min(1).max(16)}),
  z.strictObject({version,instruction:z.string().trim().min(1).max(1200),selection:selectionSchema.optional()}),
  z.strictObject({version,undo:z.literal(true)}),z.strictObject({version,redo:z.literal(true)}),z.strictObject({version,name})
]);
const copy=z.strictObject({version:version.optional(),kind:z.enum(["work","template"]),name,cardId:z.string().trim().min(1).max(80)});
async function body<T>(req:Request,schema:z.ZodType<T>):Promise<T> {
  sameOrigin(req);
  const raw=await boundedBody(req,32*1024);
  let value:unknown;
  try {value=JSON.parse(raw.toString("utf8"));} catch {throw new A2Error(400,"请输入有效的剪辑数据。");}
  const parsed=schema.safeParse(value);
  if(!parsed.success) throw new A2Error(422,"剪辑指令、版本或时间参数无效。");
  return parsed.data;
}
export async function readEditor(req:Request,id:string) {
  const {project,row}=await loadEditor(identity(req).owner,id,new URL(req.url).searchParams.get("cardId"));
  return Response.json({name:row.name,project});
}
export async function updateEditor(req:Request,id:string) {
  const owner=identity(req).owner, action=await body(req,edit);
  const state=await loadEditor(owner,id,new URL(req.url).searchParams.get("cardId"));
  checkVersion(state.project,action.version);
  if("name" in action) {
    renameEditor(owner,state,action.version,action.name);
    return Response.json({project:state.project,name:action.name});
  }
  if("instruction" in action) {
    const plan=await planEdits(owner,state,action.instruction,action.selection);
    const current=await loadEditor(owner,id,new URL(req.url).searchParams.get("cardId"));
    checkVersion(current.project,action.version);
    const project=plan.operations.length?await applyEdits(owner,current,action.version,plan.operations):current.project;
    return Response.json({project,name:current.row.name,message:plan.message,...(plan.cutout?{cutout:plan.cutout}:{})});
  }
  const project=await applyEdits(owner,state,action.version,"operations" in action?action.operations:"undo" in action?"undo":"redo");
  return Response.json({project,name:state.row.name});
}
export async function duplicateEditor(req:Request,id:string) {
  const {owner, merchantOwner}=identity(req);
  const draft = await body(req,copy);
  requireContentCard(draft.cardId, merchantOwner);
  return Response.json({record:await copyEditor(owner,id,draft,new URL(req.url).searchParams.get("cardId"))},{status:201});
}
