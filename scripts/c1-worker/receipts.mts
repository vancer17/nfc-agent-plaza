/** C1 独立生成回执。只有新消费的授权可发起生成，重启和续作仅接收已有文件或查询原任务。 */
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { proposalSchema, type Authorization } from "../../src/server/c1/charges.ts";
import { generatedMedia, generationReceipt, type GeneratedItem } from "../../src/server/c1/storage.ts";
import { generatedFile, regular, runEngine, type Creation, type Runtime } from "./engine.mts";

const provider = z.object({taskId:z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)}).strict();
const receipt = z.object({generated:z.tuple([generatedFile])}).strict();

/** 编号均由服务端签发。保留按授权分开的目录，即使尚无可用成片也能下载或恢复。 */
function location(folder:string, session:string, id:string): string {
  if (!/^[a-f0-9-]{36}$/.test(session) || !/^g-[a-f0-9-]{36}$/.test(id)) throw new Error("回执编号无效");
  return join(folder,"receipts",session,id.slice(2));
}

/** 原子改名后的回执才代表完整输出。不存在时仍保留原任务号，等待用户决定是否继续。 */
async function readReceipt(file:string): Promise<unknown> {
  try {
    await regular(file, 16 * 1024);
    return JSON.parse(await readFile(file,"utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** 从独立目录核对供应商任务和实际媒体，更新已有授权记录。删除作品后绝不重新创建数据库记录。 */
export async function collectReceipt(db:DatabaseSync, folder:string, session:string, id:string): Promise<void> {
  const entry = generationReceipt(db,session,id);
  if (!entry || entry.asset) return;
  const dir = location(folder,session,id);
  const order = proposalSchema.parse(JSON.parse(entry.proposal));
  const ticket = await readReceipt(join(dir,"provider.json"));
  if (ticket !== undefined) {
    const {taskId} = provider.parse(ticket);
    if (order.kind !== "transition" || (entry.providerTask && entry.providerTask !== taskId))
      throw new Error("生成任务不匹配");
    db.prepare("UPDATE c1_generations SET providerTask=? WHERE charge=? AND providerTask IS NULL").run(taskId,id.slice(2));
  }
  const result = await readReceipt(join(dir,"result.json"));
  if (result === undefined) return;
  const [item] = receipt.parse(result).generated;
  if (item.id !== id || item.kind !== order.kind || !(await lstat(join(dir,"generated"))).isDirectory())
    throw new Error("生成回执与授权不符");
  await regular(join(dir,"generated",id+generatedMedia(item.kind).suffix),100 * 1024 * 1024);
  db.prepare("UPDATE c1_generations SET asset=? WHERE charge=? AND asset IS NULL").run(JSON.stringify(item),id.slice(2));
}

/** 在启动时恢复已落盘且还没写入 SQLite 的回执。只读本机文件，不补发任何外部请求。 */
export async function reconcileReceipts(db:DatabaseSync, folder:string): Promise<void> {
  const rows = db.prepare(`SELECT t.session,r.charge FROM c1_generations r
    JOIN c1_charges q ON q.id=r.charge JOIN c1_turns t ON t.id=q.turn WHERE r.asset IS NULL`).all();
  for (const row of rows) {
    const id = "g-"+row.charge, session = String(row.session);
    try {
      const dir = location(folder,session,id);
      await rm(join(dir,"request.json"),{force:true});
      await collectReceipt(db,folder,session,id);
    } catch { console.error("[C1] 待核对生成回执",id); }
  }
}

/** 生成成功后立即记录媒体。续作必须提供原票据或已归档文件，永远不会隐式降级为重新下单。 */
export async function supplyAsset(db:DatabaseSync, folder:string, runtime:Runtime, session:string,
  input:Creation, order:Authorization | string, signal:AbortSignal, report:(message:string)=>void): Promise<void> {
  const fresh = typeof order !== "string";
  const id = fresh ? order.assetId : order;
  const dir = location(folder,session,id);
  if (fresh) db.prepare("INSERT INTO c1_generations(charge) VALUES(?)").run(id.slice(2));
  const entry = generationReceipt(db,session,id);
  if (!entry || (!fresh && !entry.asset && !entry.providerTask)) throw new Error("无法核实已生成的素材");
  const approved = {...proposalSchema.parse(JSON.parse(entry.proposal)),assetId:id};
  if (!entry.asset) {
    await mkdir(dir,{recursive:true,mode:0o700});
    if (!fresh) {
      // SQLite 可能还没有接收到已完成的下载。再次核对后才能清除原任务的残缺文件。
      await collectReceipt(db,folder,session,id);
    }
    if (!generationReceipt(db,session,id)?.asset) {
      signal.throwIfAborted();
      if (!fresh) await rm(join(dir,"generated"),{recursive:true,force:true});
      try {
        await runEngine(runtime,{outputDir:dir,prompt:"",history:[],assets:input.assets,
          selectedAssetIds:input.selectedAssetIds,approved,generateOnly:true,providerTaskId:entry.providerTask},signal,report);
      } finally {
        await rm(join(dir,"request.json"),{force:true});
        await collectReceipt(db,folder,session,id);
      }
    }
  }
  const item = generationReceipt(db,session,id)?.asset;
  if (!item) throw new Error("生成结果待核实");
  await attach(input,dir,item);
  input.approved = approved;
  report("生成素材已保存，正在编排成片…");
}

/** 编排进程只读归档的单一文件。版本快照中已经包含的生成素材不重复挂载。 */
async function attach(input:Creation, dir:string, item:GeneratedItem):Promise<void> {
  const path = join(dir,"generated",item.id+generatedMedia(item.kind).suffix);
  await regular(path,100 * 1024 * 1024);
  input.generated ??= [];
  if (input.generated.some(/** 同一份素材可被多个成片沿用。 */ asset => asset.id === item.id)) return;
  input.generated.push({...item,path});
  if (item.kind !== "voice") input.assets.push({id:item.id,name:item.name,path});
}
