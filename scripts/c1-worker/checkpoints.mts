/** C1 跨轮续剪。工作进程决定能否读取上一次失败的节点结果，隔离进程负责节点格式与依赖校验。 */
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { previousTurn, type Job } from "../../src/server/c1/jobs.ts";
import { turnInput } from "../../src/server/c1/storage.ts";
import type { Creation } from "./engine.mts";

const filename = "checkpoint.json";
const maxBytes = 4 * 1024 * 1024;

/** 仅接受可信任务目录中的小型普通文件。挂载前核对作用域，具体节点仍由 Python 重新校验。 */
async function compatible(dir:string,key:string): Promise<boolean> {
  try {
    const file = join(dir,filename);
    const stat = await lstat(file);
    if (!(await lstat(dir)).isDirectory() || !stat.isFile() || stat.size < 1 || stat.size > maxBytes) return false;
    const data = JSON.parse(await readFile(file,"utf8"));
    return data?.checkpointKey === key && !!data.nodes?.load_media;
  } catch { return false; }
}

/** 只在完成本轮门店、素材与历史稿授权检查后调用。请求内容可变化，原件与用途范围必须保持一致。 */
export async function bindProgress(db:DatabaseSync,folder:string,job:Job,input:Creation,revision:number):Promise<void> {
  const action = turnInput(job);
  if (!input.assets.length || input.readOnly || input.variant || input.publish || input.speech || input.sound ||
      input.musicPreview || input.approved || input.reference || action.onlySelected || action.resumeAssetId) return;
  const materials = [];
  for (const item of input.assets) {
    const file = await lstat(item.path,{bigint:true});
    if (!file.isFile()) throw new Error("续作原件已不可用");
    materials.push([item.id,String(file.ino),String(file.size),String(file.mtimeNs)]);
  }
  const key = createHash("sha256").update(JSON.stringify({
    session:job.session,owner:job.owner,shop:job.shop,revision,base:input.baseDir,preview:input.preview?.version,
    materials,music:input.music?.map(/** 当前可选曲目。 */ item=>item.id),
    layers:input.generated?.map(/** 含独立音效和装饰。 */ item=>item.id),
  })).digest("hex");
  input.checkpointKey = key;
  const previous = previousTurn(db,job);
  if (previous?.status !== "failed" || !/^[a-f0-9-]{36}$/.test(previous.id)) return;
  const prior = turnInput(previous);
  if (prior.batch || prior.onlySelected || prior.resumeAssetId || prior.reference ||
      (action.assetIds.length && JSON.stringify(prior.assetIds)!==JSON.stringify(action.assetIds))) return;
  const dir = join(folder,previous.id);
  if (await compatible(dir,key)) input.resumeCheckpoint = join(dir,filename);
}

/** 失败轮次在删除临时文件之前，仅保留可校验的分析结果以及已验收的独立候选。 */
export async function preserveProgress(input:Creation,hasCandidates:boolean):Promise<boolean> {
  const dir = input.outputDir;
  if (!input.checkpointKey || !await compatible(dir,input.checkpointKey)) return false;
  for (const entry of await readdir(dir)) {
    if (entry === filename || (hasCandidates && entry === "generated")) continue;
    await rm(join(dir,entry),{recursive:true,force:true});
  }
  return true;
}
