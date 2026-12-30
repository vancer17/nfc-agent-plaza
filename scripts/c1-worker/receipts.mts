/** C1 独立生成回执。只有新消费的授权可发起生成，重启和续作仅接收已有文件或查询原任务。 */
import { lstatSync, readFileSync } from "node:fs";
import { link, lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { proposalSchema, type Authorization } from "../../src/server/c1/charges.ts";
import { derivedAccess } from "../../src/server/c1/eligibility.ts";
import { generatedMedia, generationReceipt, type GeneratedItem } from "../../src/server/c1/storage.ts";
import { generatedFile, regular, runEngine, type Creation, type Runtime } from "./engine.mts";

const provider = z.object({
  taskId:z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  failure:z.enum(["FAILED","CANCELED"]).optional(),
}).strict();
const receipt = z.object({generated:z.tuple([generatedFile])}).strict();

/** 只将已确认的接单拒绝转成可公开提示，不向用户透传供应商原文或请求号。 */
export class GenerationDenied extends Error {
  readonly model:string;

  constructor(model:string, message:string) {
    super(message);
    this.model = model;
  }
}

/** 只在新请求未接单时判定。查单或下载的拒绝不能覆盖原任务的可恢复状态。 */
export function submissionDenial(model:unknown, trace:unknown): GenerationDenied | undefined {
  const parsed = z.object({stage:z.literal("submit"),status:z.number(),code:z.string().optional()}).safeParse(trace);
  if (typeof model !== "string" || !parsed.success || ![401,403].includes(parsed.data.status)) return;
  return new GenerationDenied(model,parsed.data.code === "AccessDenied.Unpurchased" ?
    "百炼尚未为当前账号开通这项生成服务，请联系管理员核对北京地域的模型开通状态。" :
    "百炼拒绝了这次生成请求，请联系管理员核对密钥和业务空间的模型调用权限。");
}

/** 编号均由服务端签发。保留按授权分开的目录，即使尚无可用成片也能下载或恢复。 */
function location(folder:string, session:string, id:string): string {
  if (!/^[a-f0-9-]{36}$/.test(session) || !/^g-[a-f0-9-]{36}$/.test(id)) throw new Error("回执编号无效");
  return join(folder,"receipts",session,id.slice(2));
}

/** 只同步读取原子改名后的微小回执，确保在下一条进度前完成任务号入库。 */
function readReceipt(file:string): unknown {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || !info.size || info.size > 16 * 1024) throw new Error("生成回执文件无效");
    return JSON.parse(readFileSync(file,"utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** 接单和明确失败时记录同一任务的状态。旧票据不能重开终态，迟到的失败不能覆盖已交付的素材。 */
function recordProviderTask(db:DatabaseSync, dir:string, id:string, kind:Authorization["kind"], existing?:string): void {
  const ticket = readReceipt(join(dir,"provider.json"));
  if (ticket === undefined) return;
  const {taskId,failure} = provider.parse(ticket);
  if (kind === "voice" || kind === "transcript" || (existing && existing !== taskId)) throw new Error("生成任务不匹配");
  db.prepare(`UPDATE c1_generations SET providerTask=?,providerFailure=coalesce(providerFailure,?)
    WHERE charge=? AND asset IS NULL AND (providerTask IS NULL OR providerTask=?)`)
    .run(taskId,failure ?? null,id.slice(2),taskId);
}

/** 从独立目录核对供应商任务和实际媒体，更新已有授权记录。删除作品后绝不重新创建数据库记录。 */
export async function collectReceipt(db:DatabaseSync, folder:string, session:string, id:string): Promise<void> {
  const entry = generationReceipt(db,session,id);
  if (!entry || entry.asset) return;
  const dir = location(folder,session,id);
  const order = proposalSchema.parse(JSON.parse(entry.proposal));
  recordProviderTask(db,dir,id,order.kind,entry.providerTask);
  const result = readReceipt(join(dir,"result.json"));
  if (result === undefined) return;
  const [item] = receipt.parse(result).generated;
  if (item.id !== id || item.kind !== order.kind || !(await lstat(join(dir,"generated"))).isDirectory())
    throw new Error("生成回执与授权不符");
  await regular(join(dir,"generated",id+generatedMedia(item.kind).suffix),100 * 1024 * 1024);
  if (order.spec.model === "wan2.7-videoedit" || order.spec.model === "qwen-image-3.5") {
    const data = readReceipt(join(dir,"query.json")) ?? readReceipt(join(dir,"submit.json"));
    const receipt = z.object({usage:z.record(z.string(),z.number().nonnegative())}).safeParse(data);
    const usage = receipt.data?.usage;
    const seconds = (usage?.input_video_duration ?? 0) + (usage?.output_video_duration ?? 0);
    const measured = order.spec.model === "wan2.7-videoedit" && usage?.input_video_duration && usage.output_video_duration;
    db.prepare("INSERT OR IGNORE INTO c1_usage(charge,units,estimatedNano) VALUES(?,?,?)")
      .run(id.slice(2),JSON.stringify(usage ?? {}),measured ? Math.round(seconds*600000000) : order.costFen*10000000);
  }
  if (item.kind === "music" || item.kind === "effect") {
    const log = readReceipt(join(dir,order.spec.model === "qwen-audio-3.1-tts-next" ? "submit.json" : "query.json"));
    const audit = z.object({usage:z.object({input_tokens:z.number().int().nonnegative(),output_tokens:z.number().int().nonnegative()})}).safeParse(log);
    if (item.kind === "music" || audit.success) {
      const usage = audit.data?.usage;
      const nano = item.kind === "music" ? order.costFen*10000000 :
        usage!.input_tokens*(order.spec.source ? 800 : 6000) + usage!.output_tokens*(order.spec.source ? 2700 : 12000);
      db.prepare("INSERT OR IGNORE INTO c1_usage(charge,units,estimatedNano) VALUES(?,?,?)")
        .run(id.slice(2), JSON.stringify(usage ?? {tracks:1}), nano);
    }
  }
  if (item.kind === "music") {
    if (!item.durationMs || item.durationMs > 600000 || item.durationMs < 1000) throw new Error("无效的配乐时长");
    const music = "music_" + id.slice(2), library = join(folder,"music",session);
    await mkdir(library,{recursive:true,mode:0o700});
    const source = join(dir,"generated",id+".m4a"), target = join(library,music+".m4a");
    await link(source,target).catch(async (error:NodeJS.ErrnoException) => {
      // 断电后再次收取同一回执，只能复用指向同一文件的链接。
      if (error.code !== "EEXIST" || (await lstat(target)).ino !== (await lstat(source)).ino) throw error;
    });
    const bytes = (await lstat(target)).size;
    db.prepare(`INSERT OR IGNORE INTO c1_music(id,session,name,durationMs,bytes)
      SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM c1_generations WHERE charge=?)`)
      .run(music,session,item.name,item.durationMs,bytes,id.slice(2));
  }
  db.prepare("UPDATE c1_generations SET asset=?,providerFailure=NULL WHERE charge=? AND asset IS NULL")
    .run(JSON.stringify(item),id.slice(2));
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
  // 只以 prepare 已核权的真实原件为根，生成编号须递归检查，不能凭挂载路径本身授权。
  const originals = new Set(input.assets.map(/** 原件由当前任务重新从库中装配。 */ item => item.id));
  if (!derivedAccess(db,session,originals).allowed(id)) throw new Error("生成所需素材已撤回");
  if (fresh) db.prepare("INSERT INTO c1_generations(charge) VALUES(?)").run(id.slice(2));
  // 停止和重启期间可能落下最终回执。先核对磁盘，再决定是否可以查询及清理残缺下载。
  else await collectReceipt(db,folder,session,id);
  const entry = generationReceipt(db,session,id);
  if (!entry || (!fresh && !entry.resumable)) throw new Error("没有可恢复的生成任务");
  const approved = {...proposalSchema.parse(JSON.parse(entry.proposal)),assetId:id};
  if (!entry.asset) {
    await mkdir(dir,{recursive:true,mode:0o700});
    signal.throwIfAborted();
    // 续查只能带合法任务号。不能让空编号在序列化时消失，变成新的生成请求。
    const providerTaskId = fresh ? undefined : provider.parse({taskId:entry.providerTask}).taskId;
    if (!fresh) await rm(join(dir,"generated"),{recursive:true,force:true});
    try {
      const media = input.assets.filter(item => approved.spec.source ? item.id === approved.spec.source :
        fresh && approved.kind === "transition" && (item.id === approved.spec.before || item.id === approved.spec.after));
      await runEngine(runtime,{outputDir:dir,prompt:"",history:[],assets:media,
        selectedAssetIds:input.selectedAssetIds,approved,generateOnly:true,providerTaskId},signal,report,
        /** 写入失败时保留磁盘回执，退出时再次核对，避免异常冒出子进程事件回调。 */ () => {
          try { recordProviderTask(db,dir,id,approved.kind,entry.providerTask); }
          catch { console.error("[C1] 退出时需核对任务回执",id); }
        });
    } catch (error) {
      if (fresh && !signal.aborted && !readReceipt(join(dir,"provider.json"))) {
        const denial = submissionDenial(approved.spec.model,readReceipt(join(dir,"submit.json")));
        if (denial) throw denial;
      }
      throw error;
    } finally {
      await rm(join(dir,"request.json"),{force:true});
      await collectReceipt(db,folder,session,id);
    }
  }
  const item = generationReceipt(db,session,id)?.asset;
  if (!item) {
    const entry = generationReceipt(db,session,id);
    if (entry?.providerTask && !entry.failure) throw new WaitingOnProvider();
    throw new Error("生成结果待核实");
  }
  if (item.kind === "music") {
    const musicId = "music_" + item.id.slice(2);
    input.music ??= [];
    if (!input.music.some(track => track.id === musicId)) input.music.push({
      id:musicId,path:join(folder,"music",session,musicId+".m4a"),name:item.name,durationMs:item.durationMs!,
    });
    input.approved = {...approved,assetId:musicId};
  } else {
    await attach(input,dir,item);
    input.approved = approved;
  }
  report("生成素材已保存，正在编排成片…");
}

/** 编排进程只读归档的单一文件。版本快照中已经包含的生成素材不重复挂载。 */
async function attach(input:Creation, dir:string, item:GeneratedItem):Promise<void> {
  const path = join(dir,"generated",item.id+generatedMedia(item.kind).suffix);
  await regular(path,100 * 1024 * 1024);
  input.generated ??= [];
  if (input.generated.some(/** 同一份素材可被多个成片沿用。 */ asset => asset.id === item.id)) return;
  input.generated.push({...item,path});
  if (item.kind !== "voice" && item.kind !== "effect") input.assets.push({id:item.id,name:item.name,path});
}

/** 已受理的异步任务并非失败，下次只执行查单。 */
export class WaitingOnProvider extends Error {}
