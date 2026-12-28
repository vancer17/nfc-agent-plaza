// @vitest-environment node
/** 用合成现场图片检验真实资料绑定、视觉授权、跨轮复用和归属校验。默认不访问外部服务。 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/merchant/shops/[id]/diagnosis/chat/photo/route";
import type { FieldPhotoEvidence } from "@/domain/b1/field-photo";
import { shopDataRoot, withShopDb } from "@/server/shops/store";
import { fieldOwner, fieldShop, fieldUpload, finishField, lastEvidence, startField, type FieldJob } from "@/test/run-field";
import * as workspace from "./workspace-store";
import { deleteHistory } from "./history";
import { runTool } from "./run-tools";

vi.mock("@/server/merchant-context",
  /** 隔离登录身份，保留真实门店与会话查询。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);
const live = process.env.B1_PHOTO_LIVE_TEST === "1";
let shop: string, close: () => void;
beforeEach(
  /** 各测试使用全新门店，不复用图片缓存或外部服务结果。 */
  (): void => { ({ shop, close } = fieldShop()); },
);
afterEach(
  /** 回收归一化副本、模拟进程和临时资料。 */
  (): void => close(),
);

/** 以固定尺寸生成带价格的 PNG，避免依赖真实顾客资料。 */
function photo(): File {
  const data = execFileSync("ffmpeg", ["-loglevel","error","-f","lavfi","-i","color=c=white:s=480x240",
    "-vf","drawtext=text='LUNCH 59':fontsize=48:fontcolor=black:x=55:y=85","-frames:v","1","-threads","1","-f","image2pipe","-c:v","png","pipe:1"]);
  return new File([new Uint8Array(data)], "午市.png", { type: "image/png" });
}

/** 从商户正式回看入口打开证据。 */
function get(url: string): Promise<Response> {
  return GET(new Request(new URL(url, "https://store.test")), { params: Promise.resolve({ id: shop }) });
}

/** 运行工具并从证据表取得浏览器可见依据，检查回执中没有本地下载链接。 */
async function inspect(job: FieldJob, id: string, signal: AbortSignal = AbortSignal.timeout(90000)): Promise<FieldPhotoEvidence> {
  const result = await runTool(job.access, randomUUID(), { kind: "photo", name: "现场照片", input: { id } }, signal);
  expect(result).not.toContain("/api/merchant");
  const evidence = lastEvidence(job);
  if (evidence.kind !== "photo") throw new Error("缺少照片依据。");
  return evidence;
}

it("仅附件本地生成小图，原件不变，跨设备可读，错误经营者、会话和删除后都拒绝",
  /** 故意配置可探测的模拟识别服务，确保仅附件调用从未发起外部取证。 */
  async (): Promise<void> => {
    const marker = fakeVision();
    const file = new File([await photo().arrayBuffer(), new Uint8Array(9 * 1024 * 1024)], "门店大图.png", { type: "image/png" });
    const { job, id } = await fieldUpload(shop, file, "selectedFiles");
    const result = await inspect(job, id);
    expect(result).toMatchObject({ status: "unavailable", visibleText: [], observations: [] });
    expect(result.limitations.join("")).toContain("未授权外部识别");
    expect(existsSync(marker)).toBe(false);
    finishField(job);
    const own = await get(result.url);
    expect(own.status).toBe(200);
    expect(own.headers.get("Content-Type")).toBe("image/webp");
    const image = Buffer.from(await own.arrayBuffer());
    expect(image.toString("ascii", 8, 12)).toBe("WEBP");
    expect(image.length).toBeLessThan(100000);
    const [stored] = workspace.getWorkspaceAttachments(fieldOwner, shop, { sessionId: job.sessionId }, [id]);
    expect(stored.bytes.equals(Buffer.from(await file.arrayBuffer()))).toBe(true);
    const other = startField(shop, {});
    expect((await get(result.url.replace(job.sessionId, other.sessionId))).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", "其他经营者");
    expect((await get(result.url)).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", fieldOwner);
    await deleteHistory(fieldOwner, shop, job.sessionId);
    expect((await get(result.url)).status).toBe(404);
    withShopDb(
      /** 验证私有原件和缩略图之间的级联清理。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT count(*) n FROM b1_photo_versions").get()?.n).toBe(0);
      },
    );
  },
);

/** 仅替代视觉进程的计算结果，保留真实媒体解码、调用预算、文件和租约校验。 */
function fakeVision(): string {
  const path = join(shopDataRoot(), "test-vision");
  const marker = path + ".called";
  vi.stubEnv("HTTPS_PROXY", "http://proxy.invalid");
  writeFileSync(path, '#!/bin/sh\n[ -z "$B1_WORKER_TOKEN" ] && [ "$HTTPS_PROXY" = "http://proxy.invalid" ] || exit 1\n' +
    "cat > \"$0.called\"\nprintf '%s' '" + JSON.stringify({
    status: "analyzed", visibleText: ["LUNCH 59"], observations: [], limitations: [],
  }) + "'\n");
  chmodSync(path, 0o700);
  vi.stubEnv("B1_VISION_API_KEY", "test");
  vi.stubEnv("B1_VISION_PYTHON", path);
  return marker;
}

it("主动提交照片才允许首次视觉取证，之后仅读本图的结果，不混入其他问答或扩大版本",
  /** 同一份共享版本跨会话重用，另一份相同内容的独立版本仍需重新授权。 */
  async (): Promise<void> => {
    const marker = fakeVision();
    const item = await workspace.saveWorkspaceUpload(fieldOwner, shop, {}, photo(), "shop", randomUUID());
    using reads = vi.spyOn(workspace, "workspaceBytesIn");
    const local = startField(shop, { workspaceFileIds: [item.id], evidenceScope: "selectedFiles" });
    expect((await inspect(local, item.id)).status).toBe("unavailable");
    expect(existsSync(marker)).toBe(false);
    finishField(local);
    const job = startField(shop, { workspaceFileIds: [item.id], evidenceScope: "store", message: "未授权给其他轮次的口令" });
    const first = await inspect(job, item.id);
    expect(first.status).toBe("analyzed");
    expect(readFileSync(marker, "utf8")).not.toContain("未授权给其他轮次的口令");
    finishField(job);
    vi.stubEnv("B1_VISION_PYTHON", marker + ".missing");
    const next = startField(shop, { workspaceFileIds: [item.id], evidenceScope: "selectedFiles" });
    const other = await inspect(next, item.id);
    expect(other.visibleText).toEqual(["LUNCH 59"]);
    expect(JSON.stringify(other)).not.toContain("口令");
    expect(other.url).not.toBe(first.url);
    expect(reads).toHaveBeenCalledTimes(1);
    finishField(next);
    const fresh = await fieldUpload(shop, photo(), "selectedFiles");
    expect((await inspect(fresh.job, fresh.id)).status).toBe("unavailable");
  },
);

it("伪造图片和中止的请求不能出具照片依据",
  /** 检查媒体文件签名和取消信号。 */
  async (): Promise<void> => {
    const bad = await fieldUpload(shop, new File(["不是照片"], "店铺.png"), "selectedFiles");
    await expect(inspect(bad.job, bad.id)).rejects.toMatchObject({ status: 415 });
    finishField(bad.job);
    const good = await fieldUpload(shop, photo(), "selectedFiles");
    await expect(inspect(good.job, good.id, AbortSignal.abort())).rejects.toThrow();
  },
);

it.skipIf(!live)("正式插件能够在合成价格牌上转录价格并定位区域",
  /** 仅人工开启独立实测时才向已配置的插件提交合成价格牌。 */
  async (): Promise<void> => {
    const { job, id } = await fieldUpload(shop, photo(), "store");
    const result = await inspect(job, id);
    expect(result.status).toBe("analyzed");
    expect(result.visibleText.join(" ")).toMatch(/59/);
    expect(result.observations.some(
      /** 至少有一个有效的矩形区域。 */
      (item: FieldPhotoEvidence["observations"][number]): boolean => Boolean(item.box && item.box[2] > item.box[0]),
    )).toBe(true);
  }, 90_000,
);
