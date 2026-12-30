/** B1 主模型图像投递。Web 按运行签发标准图块，原件、像素与凭证不写入事件或模型文字。 */
import { subtle } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import sharp from "sharp";
import type { z } from "zod";
import { getServerRuntimeConfig } from "@/config/runtime";
import { executionLimits, type ExecutionRequest, type RunReport, type imageResponseSchema } from "@/domain/b1/execution";
import { workspaceAttachmentLimit } from "@/domain/b1/workspace";
import { withShopDb } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { contextSchema, previewStatus } from "./chat-input";
import { bindContextFile, digest, readSource, publish, readRun, writeChat, type Run } from "./chat-store";
import { currentScope } from "./group-scope";
import { imageMimeFromBytes, staticPng } from "./image-mime";
import { pendingModel, reserveTransfer } from "./run-resources";
import { runFiles, workspaceBytesIn, workspaceImageIn } from "./workspace-store";

/** 受理时固定的原件版本、文件位置和内容摘要。 */
type Grant = NonNullable<z.infer<typeof contextSchema>["images"]>[number];
/** 只有独立执行服务能持有本请求所需的票据。 */
type ImageRequest = Extract<ExecutionRequest, { op: "image" }>;
/** 单张受信图块，准备失败时只返回对应的原件标识。 */
type ImageResponse = z.infer<typeof imageResponseSchema>;

/** 接收方变化会影响所有任务，不能误报为图片读取错误。 */
export class ProcessorChanged extends ShopError {
  /** 只返回重新授权所需的操作，不暴露端点和配置。 */
  constructor() {
    super(409, "主模型接收方已变化，请刷新页面后核对。");
  }
}

/** 每次读取、续租、发包和提交结果都从授权事实复查。已换版或失去可见性的上下文必须整体关闭。 */
export function currentImages(db: DatabaseSync, run: Run): Grant[] {
  const { images, processorId, files: selected } = contextSchema.parse(JSON.parse(run.input));
  if (processorId !== getServerRuntimeConfig().b1.processor?.id) {
    throw new ProcessorChanged();
  }
  if (!images) return [];
  const files = runFiles(db, run.owner, run.scope, run.session, run.turn_id);
  if (files.length !== selected.length) throw new ShopError(410, "本问资料范围已变更，请重新选择后发送。");
  for (const image of images) {
    const file = files[image.position - 1];
    if (file?.id !== image.id || file.version !== image.version ||
        workspaceImageIn(db, run.owner, run.scope, run.session, image.id).digest !== image.digest) {
      throw new ShopError(410, "图片版本已变更，请重新选择后发送。");
    }
  }
  return images;
}

/** 图文任务必须有本次尝试最近一包的送达依据，才能发布回答或提交模型工具操作。 */
export function requireDelivery(db: DatabaseSync, run: Run): void {
  if (currentImages(db, run).length && !db.prepare(`SELECT received FROM b1_run_packets
      WHERE run=? AND attempt=? ORDER BY sequence DESC LIMIT 1`).get(run.id, run.attempt)?.received) {
    throw new ShopError(409, "尚未收到本次请求的送达确认。");
  }
}

/** 资料工具只核对已送达图块的位置，不重复处理图片或建立数值回执。 */
export function imageReceipt(db: DatabaseSync, run: Run, id: string): string {
  const images = currentImages(db, run);
  const slots = db.prepare(`SELECT position FROM b1_run_images
    WHERE run=? AND attempt=? AND digest IS NOT NULL ORDER BY position`).all(run.id, run.attempt);
  for (const image of images) {
    if (image.id !== id) continue;
    const index = slots.findIndex(
      /** 部分图像准备失败时图块仍按成功提交的原件顺序连续编号。 */
      (row: typeof slots[number]): boolean => row.position === image.position,
    );
    if (index < 0) throw new ShopError(415, "该图像未能处理，未随本问发送。");
    return JSON.stringify({
      status: "ready", summary: "画面已随本问直接送达。", data: { 图块: index + 1, 文件序号: image.position },
      sourceRefs: [{ fileId: image.id, version: image.version }],
    });
  }
  const selected = contextSchema.parse(JSON.parse(run.input)).files.includes(id);
  throw new ShopError(415, "图片不通过此工具读取。" + (selected ? previewStatus : "该图未选入本问。"));
}

/** 只更新原文件的可见投递状态。是否引用仍由独立的引用事务决定。 */
function projectImage(db: DatabaseSync, run: Run, image: Grant, status: "failed" | "unknown" | "sent"): void {
  const source = readSource(db, run, image.id);
  if (source?.version !== image.version) throw new ShopError(409, "找不到本轮图片记录。");
  const failed = status === "failed";
  publish(db, run, { type: "source", source: {
    ...source, imageStatus: status, stage: status === "sent" ? "read" : "provided",
    summary: failed ? "图片未能处理，未发送。" : status === "sent" ? "已发送给主模型。" : "已尝试发送，送达结果未知。",
    limitations: failed ? ["请改用清晰的单帧 JPG、PNG 或 WebP，或缩小后重新上传。"] : undefined,
  } });
}

/** 领取限于尚未派发的当前尝试。异步解码前后必须以同一票据再次核验。 */
function authorizeRead(db: DatabaseSync, command: ImageRequest): { run: Run; grant: Grant } {
  const run = readRun(db, command.runId), now = Date.now();
  if (run.status !== "running" || run.thread || run.attempt !== command.attempt || run.ticket_hash !== digest(command.ticket) ||
      run.until_ms <= now || run.deadline_ms <= now || !currentScope(db, run.owner, run.scope)) {
    throw new ShopError(403, "本轮图片读取授权已结束。");
  }
  const { id, version, position } = command.image;
  const grant = currentImages(db, run).find(
    /** 执行进程不能凭可见目录或猜测的版本编号扩展许可。 */
    (item: Grant): boolean => item.id === id && item.version === version && item.position === position,
  );
  if (!grant) throw new ShopError(403, "本问未授权发送该版本。");
  return { run, grant };
}

/** 只解码已核实的静态原件。异步校正方向并去除元数据，按编码后预算限制每份图块。 */
async function normalizeImage(bytes: Buffer, mime: string): Promise<ImageResponse["content"]> {
  if (imageMimeFromBytes(bytes) !== mime || (mime === "image/png" && !staticPng(bytes))) return;
  const input = sharp(bytes, { limitInputPixels: 40_000_000, failOn: "warning" });
  const info = await input.metadata();
  if ("image/" + info.format !== mime || (info.pages ?? 1) !== 1 || info.width > 16384 || info.height > 16384) return;
  for (const size of [1600, 1024]) {
    const jpeg = await input.clone().rotate().resize(size, size, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#fff" }).jpeg({ quality: 85 }).timeout({ seconds: 4 }).toBuffer();
    const url = "data:image/jpeg;base64," + jpeg.toString("base64");
    if (url.length <= executionLimits.imageBytes / workspaceAttachmentLimit) return { url, digest: digest(url) };
  }
}

/** 读取绑定版本，在事务外转换。回传前核验授权并仅持久化摘要和长度，重试不能改变既有结果。 */
export async function prepareImage(command: ImageRequest, signal: AbortSignal): Promise<ImageResponse> {
  const { bytes, mime, hash } = withShopDb(
    /** 只按已校验的原件编号读取，摘要核验与解码不占用数据库写锁。 */
    (db: DatabaseSync): { bytes: Buffer; mime: string; hash: string } => {
      const { run, grant } = authorizeRead(db, command);
      const bytes = workspaceBytesIn(db, run.owner, run.scope, { sessionId: run.session }, grant.id);
      const { mime } = workspaceImageIn(db, run.owner, run.scope, run.session, grant.id);
      return { bytes, mime, hash: grant.digest };
    },
  );
  signal.throwIfAborted();
  const actual = Buffer.from(await subtle.digest("SHA-256", bytes)).toString("hex");
  if (actual !== hash) throw new ShopError(410, "图片原件已变化，请重新上传。");
  let content: ImageResponse["content"];
  try { content = await normalizeImage(bytes, mime); }
  catch (error) {
    // 解码器错误可能含图像元数据，仅记录关联标识。
    console.warn("[B1] 无法准备图片", { runId: command.runId, position: command.image.position, error: error instanceof Error ? error.name : "unknown" });
  }
  signal.throwIfAborted();
  return writeChat(
    /** 发送许可与图块摘要在同一写事务内确认，取消后不发布任何结果。 */
    (db: DatabaseSync): ImageResponse => {
      const { run, grant } = authorizeRead(db, command);
      const prior = db.prepare("SELECT digest FROM b1_run_images WHERE run=? AND attempt=? AND position=?")
        .get(run.id, run.attempt, grant.position);
      if (grant.digest !== hash) throw new ShopError(410, "图片版本已失效。");
      const preparedHash = content?.digest ?? null;
      if (prior && prior.digest !== preparedHash) throw new ShopError(409, "图片处理结果已变化。");
      if (!prior) {
        db.prepare("INSERT INTO b1_run_images(run,attempt,position,digest,bytes) VALUES(?,?,?,?,?)")
          .run(run.id, run.attempt, grant.position, preparedHash, content?.url.length ?? 0);
        if (!content) projectImage(db, run, grant, "failed");
      }
      return { ...command.image, content };
    },
  );
}

/** 逐包核对真实负载与获准版本。只有代理收到接收方成功响应后才给图像登记可引用的读取事实。 */
export function recordPacket(db: DatabaseSync, run: Run, event: Extract<RunReport, { kind: "sending" | "received" }>): boolean {
  const grants = currentImages(db, run);
  const prepared = grants.length ? db.prepare(`SELECT position,digest,bytes FROM b1_run_images
    WHERE run=? AND attempt=? ORDER BY position`).all(run.id, run.attempt) : [];
  const invalid = new ShopError(409, "本轮图像投递与授权或实际请求不符。");
  if (prepared.length !== grants.length) throw invalid;
  const sent = [];
  let bytes = 0;
  for (const [index, image] of grants.entries()) {
    const row = prepared[index];
    if (row.position !== image.position) throw invalid;
    if (!row.digest) continue;
    if (event.kind === "sending") {
      const ref = event.images[sent.length];
      if (ref?.position !== image.position || ref.id !== image.id || ref.version !== image.version || ref.digest !== row.digest) throw invalid;
    }
    bytes += Number(row.bytes);
    sent.push(image);
  }
  if (event.kind === "sending") {
    const last = db.prepare("SELECT sequence,received FROM b1_run_packets WHERE run=? AND attempt=? ORDER BY sequence DESC LIMIT 1")
      .get(run.id, run.attempt);
    if (event.priorImages?.length) {
      // 历史只认可相同会话、线程、接收方、版本与摘要，临时请求的成功投递不会升级成连续授权。
      const allowed = db.prepare(`SELECT 1 FROM b1_run_images i JOIN b1_runs r ON r.id=i.run AND r.attempt=i.attempt
        JOIN json_each(r.input,'$.images') j ON json_extract(j.value,'$.position')=i.position
        JOIN b1_run_context_files f ON f.run=? AND f.file=json_extract(j.value,'$.id') AND f.version=json_extract(j.value,'$.version')
        WHERE r.session=? AND r.thread=? AND r.owner=? AND r.scope=? AND r.status='done'
          AND json_extract(r.input,'$.imageScope')='session'
          AND json_extract(r.input,'$.processorId')=json_extract(?,'$.processorId') AND i.digest=? AND i.bytes=?`);
      for (const ref of event.priorImages) {
        if (!allowed.get(run.id, run.session, run.thread, run.owner, run.scope, run.input, ref.digest, ref.bytes)) throw invalid;
        bytes += ref.bytes;
      }
    }
    // 续聊和压缩可带回当前原生线程的历史图块。只有本次或同一线程已成功提交的计算可供核对。
    if (event.views?.length) {
      const allowed = db.prepare(`SELECT 1 FROM b1_run_computations c JOIN b1_runs r ON r.id=c.run
        WHERE r.session=? AND r.thread=? AND r.owner=? AND r.scope=? AND (r.id=? OR r.status='done')
        AND c.attempt=r.attempt AND c.call_id=? AND (c.operation='view_image' OR (r.status='done' AND c.operation='analyze_files' AND c.outcome='completed'))`);
      for (const view of event.views) {
        if (!allowed.get(run.session, run.thread, run.owner, run.scope, run.id, view.callId)) throw invalid;
        bytes += view.bytes;
      }
    }
    const overhead = event.bodyBytes - bytes;
    if (event.sequence !== Number(last?.sequence ?? 0) + 1 || (last && !last.received) || sent.length !== event.images.length ||
        bytes !== event.imageBytes || overhead <= 0 || overhead > executionLimits.requestBytes) throw invalid;
    if (pendingModel(db, run)) throw new ShopError(409, "上一份模型请求尚未确认完成。");
    if (!reserveTransfer(db, run, { operation: "model", sequence: event.sequence },
      event.bodyBytes, executionLimits.responseBytes)) return false;
    db.prepare("INSERT INTO b1_run_packets(run,attempt,sequence,body_bytes,image_bytes) VALUES(?,?,?,?,?)")
      .run(run.id, run.attempt, event.sequence, event.bodyBytes, bytes);
    if (!last) for (const image of sent) projectImage(db, run, image, "unknown");
  } else {
    if (!db.prepare("UPDATE b1_run_packets SET received=1 WHERE run=? AND attempt=? AND sequence=? AND received=0")
      .run(run.id, run.attempt, event.sequence).changes) throw invalid;
    if (event.sequence === 1) for (const image of sent) {
      db.prepare("INSERT OR IGNORE INTO b1_workspace_turn_refs(sessionId,turnId,item) VALUES(?,?,?)")
        .run(run.session, run.turn_id, image.id);
      bindContextFile(db, run, image.id, image.version, "content");
      projectImage(db, run, image, "sent");
    }
  }
  return true;
}
