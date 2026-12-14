/** 使用 cuttingfloor 的私有前景处理队列。SQLite 租约协调多个 Next 进程。 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { A2Asset } from "@/domain/a2/model";
import { probe } from "@/server/media/processing";
import { getA2ShopPhotoPath } from "@/server/shops/a2-photos";
import { A2Error } from "./http";
import { dataRoot, insertAssetRow, mediaPath, ownedAsset, publishedAssets, transaction, withLibrary } from "./library";

const inputSchema = z.object({
  cardId: z.string().trim().min(1).max(80).transform(v => v.toUpperCase()),
  sourceAssetId: z.string().min(1).max(180),
  startFrame: z.number().int().min(0).max(1799),
  durationFrames: z.number().int().min(1).max(1800),
  subject: z.enum(["people","product"]),
  background: z.object({ kind: z.enum(["asset","merchant","color"]), value: z.string().min(1).max(180) }).strict(),
}).strict();
type Input = z.infer<typeof inputSchema>;
export type CutoutJob = {
  id: string; status: "queued" | "running" | "succeeded" | "failed"; asset?: A2Asset; error?: string;
};
interface Row {
  id: string; owner: string; input: string; status: CutoutJob["status"]; result: string | null; error: string | null; lease: string | null;
}
const LEASE_MS = 90_000;

function withCutoutJobs<T>(run: (db: DatabaseSync) => T) {
  return withLibrary(db => {
    db.exec(`CREATE TABLE IF NOT EXISTS a2_cutout_jobs (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, input TEXT NOT NULL, status TEXT NOT NULL,
      lease TEXT, expires INTEGER, result TEXT, error TEXT, created INTEGER NOT NULL
    ); CREATE INDEX IF NOT EXISTS a2_cutout_owner ON a2_cutout_jobs(owner,created);`);
    return run(db);
  });
}

function view(row: Row): CutoutJob {
  return { id: row.id, status: row.status, ...(row.result ? { asset: JSON.parse(row.result) } : {}),
    ...(row.error ? {error:row.error} : {}) };
}

function localRuntime(subject: Input["subject"]) {
  const root = resolve(/*turbopackIgnore: true*/ process.env.A2_CUTOUT_RUNTIME || join(homedir(), ".local/share/a2-cutout"));
  const files = subject === "people"
    ? ["bin/cf-vision", ...["portrait","square","landscape"].map(v => "models/modnet-" + v + ".onnx")]
    : ["bin/cf-segment", "models/birefnet-lite.onnx"];
  if (!files.every(v => existsSync(join(root, v)))) throw new A2Error(503, "此设备的前景模型尚未安装。");
  return root;
}

/** 所有传给本机程序的路径都从当前权限记录解析，时段使用工作台的 30fps 时间基。 */
function inputs(owner: string, input: Input) {
  const samples = publishedAssets(input.cardId);
  const source = ownedAsset(owner,input.sourceAssetId);
  if (source.kind !== "video" || !source.frames || input.startFrame + input.durationFrames > source.frames) {
    throw new A2Error(422, "请选择一个有效的视频镜头区间。");
  }
  const {kind,value} = input.background;
  let bgArgs: string[];
  if (kind === "color") {
    if (!/^#[0-9a-f]{6}$/i.test(value)) throw new A2Error(422, "请使用六位十六进制背景颜色。");
    bgArgs = ["--color",value];
  } else if (kind === "merchant") {
    bgArgs = ["--background",getA2ShopPhotoPath(input.cardId,value)];
  } else {
    const sample = samples.find(a => a.id === value && a.kind === "image");
    if (sample) bgArgs = ["--background",join(/*turbopackIgnore: true*/ process.cwd(),"public",sample.url)];
    else {
      const image = ownedAsset(owner,value);
      if (image.kind !== "image") throw new A2Error(422, "请选择一张背景照片。");
      bgArgs = ["--background",mediaPath(image.id,"image")];
    }
  }
  return { source, path: mediaPath(source.id,"video"), bgArgs };
}

export function submitCutout(owner: string, raw: unknown): CutoutJob {
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) throw new A2Error(422, "请检查镜头、保留的主体和目标背景。");
  const input = parsed.data;
  inputs(owner,input);
  localRuntime(input.subject);
  const payload = JSON.stringify(input);
  const job = withCutoutJobs(db => transaction(db,() => {
    const duplicate = db.prepare("SELECT * FROM a2_cutout_jobs WHERE owner=? AND input=? AND status IN ('queued','running') ORDER BY created DESC LIMIT 1")
      .get(owner,payload) as unknown as Row | undefined;
    if (duplicate) return view(duplicate);
    const queued = db.prepare("SELECT count(*) AS total, coalesce(sum(owner=?),0) AS mine FROM a2_cutout_jobs WHERE status IN ('queued','running')").get(owner)!;
    if (Number(queued.mine) >= 2 || Number(queued.total) >= 20) throw new A2Error(429, "当前背景处理任务较多，请在已有任务完成后重试。");
    const id = randomUUID();
    db.prepare("INSERT INTO a2_cutout_jobs(id,owner,input,status,created) VALUES(?,?,?,'queued',?)").run(id,owner,payload,Date.now());
    return {id,status:"queued" as const};
  }));
  startCutoutWorker();
  return job;
}

export function getCutout(owner: string,id: string): CutoutJob {
  const row = withCutoutJobs(db => db.prepare("SELECT * FROM a2_cutout_jobs WHERE owner=? AND id=?").get(owner,id)) as unknown as Row | undefined;
  if (!row) throw new A2Error(404,"找不到该背景处理任务。");
  if (row.status === "queued" || row.status === "running") startCutoutWorker();
  return view(row);
}

function claim() {
  const now = Date.now(), lease = randomUUID();
  return withCutoutJobs(db => db.prepare(`UPDATE a2_cutout_jobs SET status='running',lease=?,expires=?
    WHERE id=(SELECT id FROM a2_cutout_jobs WHERE status='queued' OR (status='running' AND expires<=?) ORDER BY created,rowid LIMIT 1)
      AND NOT EXISTS(SELECT 1 FROM a2_cutout_jobs WHERE status='running' AND expires>?) RETURNING *`)
    .get(lease,now+LEASE_MS,now,now)) as unknown as Row | undefined;
}

function render(args: string[], timeoutMs: number, signal: AbortSignal): Promise<void> {
  const script = join(/*turbopackIgnore: true*/ process.cwd(),"scripts","a2-cutout","render.py");
  return new Promise((accept,reject) => {
    const child = spawn("python3",[script,...args],{detached:true,stdio:["ignore","ignore","pipe"]});
    function stop() { if (child.pid) { try { process.kill(-child.pid,"SIGKILL"); } catch { /* 已退出 */ } } }
    if (signal.aborted) stop();
    signal.addEventListener("abort",stop,{once:true});
    const timer = setTimeout(stop,timeoutMs);
    let tail = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { tail=(tail+chunk).slice(-1500); });
    child.once("error", reject);
    child.once("close",(code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort",stop);
      if (code === 0) accept();
      else if (code === 3) reject(new A2Error(422,"此区间未识别到清晰的所选主体，请更换保留类型或裁剪到主体出现的片段。"));
      else {
        console.error("[A2] 前景模型运行未完成",code,tail);
        reject(new A2Error(422,"本机未能完成抠像，请重试或缩短选定片段。"));
      }
    });
  });
}

async function processJob(row: Row) {
  const controller = new AbortController();
  const dir = await mkdtemp(join(dataRoot(),"cutout-"));
  const beat = setInterval(() => {
    try {
      const update = withCutoutJobs(db => db.prepare("UPDATE a2_cutout_jobs SET expires=? WHERE id=? AND lease=?")
        .run(Date.now()+LEASE_MS,row.id,row.lease));
      if (!update.changes) controller.abort();
    } catch (e) { console.error("[A2] 更新背景处理租约失败",e); }
  },20_000);
  try {
    const input: Input = JSON.parse(row.input);
    const source = inputs(row.owner,input);
    const output = join(dir,"clip.mp4");
    await render(["--runtime",localRuntime(input.subject),"--source",source.path,"--output",output,
      "--subject",input.subject,"--start",String(input.startFrame),"--frames",String(input.durationFrames),...source.bgArgs],
      (60 + input.durationFrames * (input.subject === "people" ? 1 : 6)) * 1000, controller.signal);
    const [before,after,file] = await Promise.all([probe(source.path,"mov"),probe(output,"mov"),stat(output)]);
    const video = after.streams.find(s => s.codec_type === "video");
    if (Number(video?.nb_frames) !== input.durationFrames || !video?.width || !video.height ||
      (before.streams.some(s => s.codec_type === "audio") && !after.streams.some(s => s.codec_type === "audio"))) {
      throw new A2Error(422,"处理结果的声音或帧数不完整，请重试。");
    }
    // 提交前再次核对原素材及门店照片授权；此后客户持有自己生成的派生文件。
    inputs(row.owner,input);
    const asset = {id:"cut_"+row.id,name:(source.source.name.replace(/\.[^./]+$/,"").slice(0,50) + " · 换背景.mp4"),
      kind:"video" as const, frames:input.durationFrames,width:video.width,height:video.height,bytes:file.size};
    const dest = mediaPath(asset.id,"video");
    let placed = false;
    try {
      withCutoutJobs(db => transaction(db,() => {
        if (!db.prepare("SELECT id FROM a2_cutout_jobs WHERE id=? AND lease=?").get(row.id,row.lease)) return;
        const saved = insertAssetRow(db,row.owner,asset);
        renameSync(output,dest);
        placed = true;
        db.prepare("UPDATE a2_cutout_jobs SET status='succeeded',result=?,lease=NULL,expires=NULL WHERE id=? AND lease=?")
          .run(JSON.stringify(saved),row.id,row.lease);
      }));
    } catch(e) { if (placed) rmSync(dest,{force:true}); throw e; }
  } finally { clearInterval(beat); await rm(dir,{recursive:true,force:true}); }
}

const state = globalThis as typeof globalThis & {a2CutoutWorker?: {running:boolean,timer?:NodeJS.Timeout}};
export function startCutoutWorker() {
  const worker = state.a2CutoutWorker ??= {running:false};
  async function tick() {
    if (worker.running) return;
    worker.running = true;
    try {
      let job: Row | undefined;
      while ((job=claim())) {
        try { await processJob(job); }
        catch(e) {
          const error = e instanceof A2Error ? e.message : "本机背景处理失败，请重试。";
          if (!(e instanceof A2Error)) console.error("[A2] 背景处理失败",e);
          const {id,lease} = job;
          withCutoutJobs(db => db.prepare("UPDATE a2_cutout_jobs SET status='failed',error=?,lease=NULL,expires=NULL WHERE id=? AND lease=?")
            .run(error,id,lease));
        }
      }
    } catch(e) { console.error("[A2] 背景队列暂时不可用",e); }
    finally { worker.running=false; }
  }
  if (!worker.timer) { worker.timer = setInterval(() => void tick(),20_000); worker.timer.unref(); }
  void tick();
}
