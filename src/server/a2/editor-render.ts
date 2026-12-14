import { randomUUID } from "node:crypto";
import { access, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { A2Error } from "./http";
import { dataRoot } from "./library";
import { readMediaFile } from "./media";
import { checkVersion, loadEditor } from "./editor-project";
import { renderOccProject } from "./occ-engine";

const pending = new Map<string,Promise<void>>();
export async function editorMovie(request:Request,owner:string,id:string) {
  const query=new URL(request.url).searchParams;
  const state=await loadEditor(owner,id,query.get("cardId"));
  const requested=query.get("version");
  if(requested!==null && !/^\d{1,12}$/u.test(requested)) throw new A2Error(422,"作品版本无效。");
  const version=requested===null?state.project.version:Number(requested);
  checkVersion(state.project,version);
  // The player and download read the same encoded file for this revision.
  const dir=join(dataRoot(),"editor-cache",state.folder),name=version+".mp4",file=join(dir,name);
  if(!await access(file).then(()=>true,()=>false)) {
    let job=pending.get(file);
    if(!job) {
      job=(async()=>{
        await mkdir(dir,{mode:0o700,recursive:true});
        const bytes=await renderOccProject(state.directory,version,{preview:false});
        const temp=join(dir,randomUUID()+".partial");
        try {await writeFile(temp,bytes,{mode:0o600});await rename(temp,file);} finally {await rm(temp,{force:true});}
        for(const entry of await readdir(dir)) {
          const match=/^(\d+)\.mp4$/u.exec(entry);
          if(match && Number(match[1])<version) await rm(join(dir,entry),{force:true});
        }
      })().finally(()=>pending.delete(file));
      pending.set(file,job);
    }
    await job;
  }
  // Permissions and timeline may have changed during a long render.
  const latest=await loadEditor(owner,id,query.get("cardId"));
  checkVersion(latest.project,version);
  const inline=query.get("preview")==="1",filename=encodeURIComponent(latest.row.name+".mp4").replace(/'/g,"%27");
  return readMediaFile(file,request,new Headers({"Content-Type":"video/mp4","Content-Disposition":
    (inline?"inline":"attachment")+"; filename=\"a2-video.mp4\"; filename*=UTF-8''"+filename}));
}
