import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { getServerRuntimeConfig } from "@/config/runtime";
import { occOperationSchema, type OccOperation, type OccView } from "@/domain/a2/occ";
import { withMediaSlot } from "@/server/media/processing";
import { A2Error } from "./http";

export interface OccInputAsset { id: string; path: string; kind: "image" | "video"; name: string }
export interface OccSeedClip {
  asset: OccInputAsset; startFrame: number; durationFrames: number; text?: string;
  textStyle?: "title" | "subtitle"; fit?: "cover" | "contain"; focusX?: number; focusY?: number; muted?: boolean;
}

interface Reply<T> { ok: boolean; value: T; status?: number; error?: string }
type Request = { action: string; [key: string]: unknown };

/** Keep OCC's SQLite profile, browser and media store private to the owned work. */
async function request<T>(directory: string, body: Request): Promise<T> {
  const dir = resolve(directory);
  const runtime = getServerRuntimeConfig();
  const home = runtime.storage.a2OccHome;
  const script = join(/* turbopackIgnore: true */ process.cwd(), "scripts/a2-occ/worker.mjs");
  const envHome = join(dir, "runtime-home");
  await mkdir(envHome, { recursive: true, mode: 0o700 });
  await mkdir(join(dir, "tmp"), { recursive: true, mode: 0o700 });
  const timeLimit = body.action === "render" ? 310_000 : 45_000;
  const args = ["--no-fork", "--timeout", "12", "--conflict-exit-code", "75", join(dir, "lock"),
    process.execPath, "--import", "tsx", script, dir];
  return new Promise<T>((accept, reject) => {
    const child = spawn("flock", args, {
      cwd: home, detached: true, stdio: ["pipe", "pipe", "pipe"],
      env: { NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, LANG: "C.UTF-8", HOME: envHome, TMPDIR: join(dir, "tmp"),
        OPENCHATCUT_DATA_DIR: join(dir, "store"), OPENCHATCUT_DEV_PROFILE_ID: "bdce4b81-7fc2-4760-9bab-ab734ac070d1",
        CC_BROWSER_EXECUTABLE: runtime.storage.a2OccChromium, OPENCHATCUT_RENDER_CONCURRENCY: "2" },
    });
    const stdout: Buffer[] = [];
    let size = 0, stderr = "", stopped = false;
    const terminate = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
    };
    const timeout = setTimeout(() => { stopped = true; terminate(); }, timeLimit);
    timeout.unref();
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 512_000) { stopped = true; terminate(); } else stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
    child.once("error", () => { clearTimeout(timeout); reject(new A2Error(503, "剪辑引擎尚未就绪，请联系管理员。")); });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (stopped) return reject(new A2Error(503, "剪辑引擎本次处理超过限制，请稍后重试。"));
      if (code === 75) return reject(new A2Error(409, "作品仍在处理上一项操作，请稍后重试。"));
      try {
        const result = JSON.parse(Buffer.concat(stdout).toString("utf8")) as Reply<T>;
        if (code || !result.ok) {
          if ((result.status ?? 500) >= 500) console.error("[A2 OCC]", stderr);
          return reject(new A2Error(result.status ?? 500, result.error || "剪辑引擎执行失败。"));
        }
        accept(result.value);
      } catch {
        console.error("[A2 OCC]", code, stderr);
        reject(new A2Error(503, "剪辑引擎未返回有效结果，请联系管理员。"));
      }
    });
    child.stdin.on("error", () => { /* spawn/close reports command failure */ });
    child.stdin.end(JSON.stringify(body));
  });
}

export function openOccProject(directory: string, seed: { name: string; clips: OccSeedClip[] }): Promise<OccView> {
  return request(directory, { action: "open", seed });
}
export function readOccProject(directory: string): Promise<OccView> {
  return request(directory, { action: "read" });
}
export function editOccProject(directory: string, baseVersion: number, operations: OccOperation[], assets: OccInputAsset[] = []): Promise<OccView> {
  const parsed = z.array(occOperationSchema).min(1).max(40).safeParse(operations);
  if (!parsed.success) throw new A2Error(422, "剪辑操作参数无效。");
  return request(directory, { action: "edit", baseVersion, operations: parsed.data, assets });
}
export function undoOccProject(directory: string, baseVersion: number, { allowedAssetIds }: { allowedAssetIds?: string[] } = {}): Promise<OccView> {
  return request(directory, { action: "undo", baseVersion, allowedAssetIds });
}
export function redoOccProject(directory: string, baseVersion: number, { allowedAssetIds }: { allowedAssetIds?: string[] } = {}): Promise<OccView> {
  return request(directory, { action: "redo", baseVersion, allowedAssetIds });
}

export async function renderOccProject(directory: string, baseVersion: number, { preview = false }: { preview?: boolean } = {}): Promise<Buffer> {
  return withMediaSlot(async () => {
    const temp = await mkdtemp("/tmp/a2r-");
    const resultFile = join(temp, "output.mp4");
    try {
      await request(directory, { action: "render", baseVersion, preview, resultFile });
      return await readFile(resultFile);
    } finally { await rm(temp, { recursive: true, force: true }); }
  });
}

/** Source and destination locks are acquired sequentially to avoid lock-order deadlocks. */
export async function cloneOccProject(directory: string, destination: string, version: number): Promise<OccView> {
  if (resolve(directory) === resolve(destination)) throw new A2Error(409, "源工程和目标工程相同。");
  const bundle = await mkdtemp(join(/* turbopackIgnore: true */ tmpdir(), "a2-occ-clone-"));
  try {
    await request(directory, { action: "bundle", baseVersion: version, bundle });
    return await request(destination, { action: "restore", bundle });
  } finally { await rm(bundle, { recursive: true, force: true }); }
}
