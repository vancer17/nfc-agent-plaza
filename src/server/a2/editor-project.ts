import { recordA2Entry } from "./entry-scope";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { A2Record, A2Shot } from "@/domain/a2/model";
import type { OccOperation, OccView } from "@/domain/a2/occ";
import { A2Error } from "./http";
import { dataRoot, listLibrary, mediaPath, ownedAsset, publishedAssets, transaction, withLibrary } from "./library";
import { cloneOccProject, editOccProject, openOccProject, readOccProject, redoOccProject, undoOccProject } from "./occ-engine";

interface Row {
  id: string; name: string; card: string; shots: string; kind: A2Record["kind"]; platform: A2Record["platform"];
  version: number; folder: string | null;
}
function rowFor(owner: string, id: string, entryCardId: string | null = null): Row {
  const row = withLibrary(db => db.prepare("SELECT r.*,p.folder FROM records r LEFT JOIN occ_projects p ON p.record=r.id WHERE r.owner=? AND r.id=?")
    .get(owner, id)) as unknown as Row | undefined;
  if (!row) throw new A2Error(404,"未找到当前设备的作品或母版。");
  recordA2Entry(row.card, entryCardId);
  return row;
}
function sources(owner: string, card: string) {
  const publicAssets = new Map(publishedAssets(card).map(a => [a.id,a]));
  return (id: string) => {
    const sample = publicAssets.get(id);
    if (sample) return {id,kind:sample.kind,name:sample.name,path:join(process.cwd(),"public",sample.url)};
    const asset = ownedAsset(owner,id);
    return {id,kind:asset.kind,name:asset.name,path:mediaPath(id,asset.kind)};
  };
}
function ids(project: OccView) { return [...new Set(project.clips.map(c => c.assetId))]; }
function validateSources(owner: string,card: string,project: OccView) { ids(project).forEach(sources(owner,card)); }
function projectDir(folder: string) { return join(dataRoot(),"editor",folder); }
function shotSummary(project: OccView): A2Shot[] {
  return project.clips.map(c => ({id:c.id,assetId:c.assetId,startFrame:c.sourceStartFrame,durationFrames:c.durationFrames,
    text:"",focusX:c.focusX,focusY:c.focusY,fit:c.fit,muted:c.volume===0,replaceable:true}));
}
function syncIndex(row: Row,project: OccView) {
  withLibrary(db => transaction(db,() => {
    const changed = db.prepare("UPDATE occ_projects SET revision=?,sources=? WHERE record=? AND revision<?")
      .run(project.version,JSON.stringify(ids(project)),row.id,project.version).changes;
    if (changed) db.prepare("UPDATE records SET shots=?,updated=?,version=version+1 WHERE id=?").run(JSON.stringify(shotSummary(project)),new Date().toISOString(),row.id);
  }));
}
export function isNativeRecord(owner: string,id: string,entryCardId: string | null = null) {
  return Boolean(rowFor(owner,id,entryCardId).folder);
}

export async function loadEditor(owner: string,id: string,entryCardId: string | null = null) {
  const row = rowFor(owner,id,entryCardId);
  const cardId = recordA2Entry(row.card,entryCardId).cardId;
  let folder = row.folder;
  let project: OccView;
  if (!folder) {
    if (row.kind==="template") throw new A2Error(422,"请先从分镜母版创建作品，补齐镜头后即可进入剪辑台。");
    const resolve = sources(owner,cardId);
    const clips = (JSON.parse(row.shots) as A2Shot[]).map(s => {
      if (!s.assetId) throw new A2Error(422,"请先补齐镜头素材。");
      return {...s,asset:resolve(s.assetId)};
    });
    folder = createHash("sha256").update([owner,row.id,row.version].join("/")).digest("hex");
    await mkdir(join(dataRoot(),"editor"),{recursive:true,mode:0o700});
    project = await openOccProject(projectDir(folder),{name:row.name,clips});
    withLibrary(db => transaction(db,() => {
      const current = db.prepare("SELECT version FROM records WHERE owner=? AND id=?").get(owner,id);
      if (!current) throw new A2Error(404,"该作品已删除。");
      const bound = db.prepare("SELECT folder FROM occ_projects WHERE record=?").get(id);
      if (bound?.folder === folder) return;
      if (bound || current.version !== row.version) throw new A2Error(409,"作品已更新，请重新打开。");
      db.prepare("INSERT INTO occ_projects(record,folder,revision,sources) VALUES(?,?,?,?)").run(id,folder,project.version,JSON.stringify(ids(project)));
    }));
  } else project = await readOccProject(projectDir(folder));
  validateSources(owner,cardId,project);
  syncIndex(row,project);
  return {row,cardId,project,directory:projectDir(folder),folder};
}
export function checkVersion(project: OccView,version: number) {
  if (project.version !== version) throw new A2Error(409,"作品已在其他页面更新，请刷新后重试。");
}
export type OpenEditor = Awaited<ReturnType<typeof loadEditor>>;
export async function applyEdits(owner: string,state: OpenEditor,version: number,operations: OccOperation[] | "undo" | "redo") {
  checkVersion(state.project,version);
  const resolve = sources(owner,state.cardId);
  const assets = typeof operations === "string" ? [] : [...new Set(operations.flatMap(op => op.type==="clip.replace" || op.type==="clip.add" ? [op.assetId] : []))].map(resolve);
  const historyOptions = typeof operations === "string" ? {allowedAssetIds:[
    ...listLibrary(owner,state.cardId).assets.map(a=>a.id),...publishedAssets(state.cardId).map(a=>a.id)
  ]} : undefined;
  const project = operations==="undo" ? await undoOccProject(state.directory,version,historyOptions)
    : operations==="redo" ? await redoOccProject(state.directory,version,historyOptions)
    : await editOccProject(state.directory,version,operations,assets);
  syncIndex(state.row,project);
  validateSources(owner,state.cardId,project);
  return project;
}
export function renameEditor(owner:string,state:OpenEditor,version:number,name:string) {
  checkVersion(state.project,version);
  const changed=withLibrary(db=>db.prepare("UPDATE records SET name=?,updated=?,version=version+1 WHERE id=? AND owner=? AND EXISTS(SELECT 1 FROM occ_projects WHERE record=? AND revision=?)")
    .run(name,new Date().toISOString(),state.row.id,owner,state.row.id,version).changes);
  if(!changed) throw new A2Error(409,"作品已更新，请刷新后重试。");
}
export async function copyEditor(owner:string,id:string,draft:{version?:number;cardId:string;kind:"template"|"work";name:string},entryCardId:string|null=null):Promise<A2Record> {
  const source = rowFor(owner,id);
  // 个人母版可以跨店另存，更新原工程始终要求同店；当前入口须属于目标门店。
  if (entryCardId !== null) recordA2Entry(draft.cardId,entryCardId);
  const state = await loadEditor(owner,id,source.kind === "template" ? null : entryCardId);
  const version = draft.version ?? state.project.version;
  checkVersion(state.project,version);
  const cardId = draft.cardId.toUpperCase();
  validateSources(owner,cardId,state.project);
  const newId = randomUUID(),folder = randomUUID(),directory = projectDir(folder);
  try {
    const project = await cloneOccProject(state.directory,directory,version);
    const record: A2Record = {id:newId,editor:"occ",kind:draft.kind,cardId,name:draft.name,platform:state.row.platform,
      shots:shotSummary(project),version:1,updatedAt:new Date().toISOString()};
    validateSources(owner,cardId,project);
    withLibrary(db => transaction(db,() => {
      db.prepare("INSERT INTO records(id,owner,kind,card,name,platform,shots,version,updated) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(record.id,owner,record.kind,cardId,record.name,record.platform,JSON.stringify(record.shots),1,record.updatedAt);
      db.prepare("INSERT INTO occ_projects(record,folder,revision,sources) VALUES(?,?,?,?)").run(newId,folder,project.version,JSON.stringify(ids(project)));
    }));
    return record;
  } catch(e) { await rm(directory,{recursive:true,force:true}); throw e; }
}
