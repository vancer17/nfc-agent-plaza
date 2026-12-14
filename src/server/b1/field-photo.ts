/** 经营会话现场照片：校验归属、归一化、通过视觉插件取证，随会话删除。 */
import "server-only";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { FIELD_PHOTO_LIMIT, type FieldPhotoEvidence } from "@/domain/b1/field-photo";
import { detectMedia, encodePhoto, probe, requireVisual, withMediaSlot } from "@/server/media/processing";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { reserveB1Generation } from "./private-inputs";

export interface FieldPhotoScope { owner: string; shop: string; sessionId: string }

const coord = z.number().int().min(0).max(1000);
const observedSchema = z.object({
  status: z.enum(["analyzed", "unavailable"]),
  observations: z.array(z.object({text: z.string().min(1).max(180), box: z.tuple([coord, coord, coord, coord])})).max(10),
  visibleText: z.array(z.string().max(180)).max(18),
  limitations: z.array(z.string().max(400)).max(4),
});

function photoSchema(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS b1_field_photos (
    id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES b1_host_sessions(id) ON DELETE CASCADE,
    image BLOB NOT NULL);
    CREATE INDEX IF NOT EXISTS b1_field_photo_session ON b1_field_photos(session)`);
}

function assertScope(db: DatabaseSync, scope: FieldPhotoScope) {
  const source = process.env.B1_HOST_DATASOURCE_ID;
  if (!source || process.env.B1_HOST_SHOP_ID !== scope.shop ||
      !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='b1_host_sessions'").get() ||
      !db.prepare(`SELECT 1 FROM b1_host_sessions s JOIN shops h ON h.id=s.shop AND h.owner=s.owner
        WHERE s.id=? AND s.shop=? AND s.owner=? AND s.datasource=?`).get(scope.sessionId, scope.shop, scope.owner, source)) {
    throw new ShopError(404, "找不到当前门店会话中的现场照片。");
  }
}

function unavailable(message: string): z.infer<typeof observedSchema> {
  return {status: "unavailable", observations: [], visibleText: [], limitations: [message]};
}

async function normalize(file: File, dir: string) {
  if (!file.size || file.size > FIELD_PHOTO_LIMIT) throw new ShopError(413, "请选择 16 MiB 以内的非空照片。");
  const bytes = Buffer.from(await file.arrayBuffer());
  const {kind, format} = detectMedia(bytes);
  if (kind !== "image") throw new ShopError(415, "现场照片支持 JPEG、PNG 或 WebP。");
  const input = join(dir, "source");
  const image = join(dir, "现场照片.webp");
  await writeFile(input, bytes, {mode: 0o600});
  requireVisual(await probe(input, format), "image");
  await encodePhoto(input, format, image, 1600);
  await rm(input);
  return image;
}

async function observe(image: string, question: string, signal: AbortSignal) {
  const configuredBase = process.env.A1_LLM_BASE_URL || "https://dashscope.aliyuncs.com/compatible-mode/v1";
  const base = process.env.B1_VISION_BASE_URL || configuredBase;
  const key = process.env.B1_VISION_API_KEY || (base === configuredBase ? process.env.ALIBABA_API_KEY : undefined);
  if (!key) return unavailable("照片已收录，当前未配置视觉服务，尚未识别画面。");
  if (!reserveB1Generation()) return unavailable("照片已收录，今天的图像识别额度已用完。");
  const python = process.env.B1_VISION_PYTHON || join(homedir(), ".local/share/nfc-b1-vision/venv/bin/python");
  const args = ["-I", join(process.cwd(), "scripts/b1-field-photo/read_photo.py"), image];
  const env: NodeJS.ProcessEnv = {NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, LANG: "C.UTF-8", B1_VISION_API_KEY: key,
    B1_VISION_BASE_URL: base, B1_VISION_MODEL: process.env.B1_VISION_MODEL || "qwen3-vl-plus",
    QWEN_MM_CHAT_TIMEOUT: "30"};
  for (const name of ["HTTPS_PROXY","HTTP_PROXY","ALL_PROXY","NO_PROXY","https_proxy","http_proxy","all_proxy","no_proxy","SSL_CERT_FILE","REQUESTS_CA_BUNDLE"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const worker = execFile(/* turbopackIgnore: true */ python, args, {env, signal, timeout: 80_000, killSignal:"SIGKILL", maxBuffer: 100_000},
        (error, stdout) => error ? reject(error) : resolve(stdout));
      worker.stdin?.on("error", () => {});
      worker.stdin?.end(question.slice(0, 1200));
    });
    return observedSchema.parse(JSON.parse(output));
  } catch (error) {
    signal.throwIfAborted();
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return unavailable(missing ? "照片已收录，现场识别组件尚未安装。" : "照片已收录，本次视觉识别未完成，可稍后重新提交。");
  }
}

/** 原生线程分配完成后调用，仅向已配置的图像端点传送当前经营者主动发送的照片。 */
export async function inspectFieldPhoto(scope: FieldPhotoScope, file: File, question: string, signal: AbortSignal): Promise<FieldPhotoEvidence> {
  withShopDb(db => assertScope(db, scope));
  signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "b1-field-photo-"));
  try {
    const image = await withMediaSlot(() => normalize(file, dir));
    const inspection = await observe(image, question, signal);
    signal.throwIfAborted();
    const bytes = await readFile(image);
    const photoId = randomUUID();
    const uploadedAt = new Date().toISOString();
    withShopDb(db => {
      assertScope(db, scope);
      photoSchema(db);
      db.prepare("INSERT INTO b1_field_photos(id,session,image) VALUES(?,?,?)").run(photoId, scope.sessionId, bytes);
    });
    const query = new URLSearchParams({sessionId: scope.sessionId, photoId});
    return {kind:"photo", photoId, uploadedAt, url: `/api/merchant/shops/${encodeURIComponent(scope.shop)}/diagnosis/chat/photo?${query}`, ...inspection};
  } finally { await rm(dir, {recursive: true, force: true}); }
}

export function removeFieldPhoto(scope: FieldPhotoScope, photoId: string): void {
  withShopDb(db => {
    photoSchema(db);
    db.prepare(`DELETE FROM b1_field_photos WHERE id=? AND session IN
      (SELECT id FROM b1_host_sessions WHERE id=? AND owner=? AND shop=?)`).run(photoId, scope.sessionId, scope.owner, scope.shop);
  });
}

export function readFieldPhoto(scope: FieldPhotoScope, photoId: string): Response {
  if (!z.uuid().safeParse(photoId).success || !z.uuid().safeParse(scope.sessionId).success) throw new ShopError(400, "现场照片链接格式无效。");
  const bytes = withShopDb(db => {
    assertScope(db, scope);
    photoSchema(db);
    return db.prepare("SELECT image FROM b1_field_photos WHERE id=? AND session=?").get(photoId, scope.sessionId)?.image;
  });
  if (!(bytes instanceof Uint8Array)) throw new ShopError(404, "这张照片不在当前会话中。");
  return new Response(new Uint8Array(bytes), {headers: {"Content-Type": "image/webp", "Cache-Control": "private, no-store"}});
}
