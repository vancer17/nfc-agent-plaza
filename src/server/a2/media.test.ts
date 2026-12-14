// @vitest-environment node
/** 用合成的短片检验上传转码、私有读取、Range 及依赖删除行为。 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createShop, saveShop } from "@/server/shops/store";
import { POST as upload } from "@/app/api/a2/assets/route";
import { GET as library, POST as save } from "@/app/api/a2/library/route";
import { GET as media, DELETE as remove } from "@/app/api/a2/assets/[id]/route";
import { DELETE as removeRecord } from "@/app/api/a2/library/[id]/route";

/** 项目的公共测试清理器会调用 Web Storage，服务端媒体测试不读写其中的数据。 */
beforeAll(() => {
  vi.stubGlobal("localStorage", { clear() {} });
  vi.stubGlobal("sessionStorage", { clear() {} });
});
afterAll(() => vi.unstubAllGlobals());

const root = "http://localhost/api/a2";
const available = ["ffmpeg", "ffprobe"].every((cmd) => spawnSync(cmd, ["-version"], { stdio: "ignore" }).status === 0);

/** 使用真实 multipart 字节，覆盖客户端文件类型和真实文件格式两者的边界。 */
function fileRequest(bytes: Buffer, name: string, cookie: string): Request {
  const boundary = "a2-demo-test-boundary";
  const prefix = Buffer.from("--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"" + name + "\"\r\nContent-Type: application/octet-stream\r\n\r\n");
  const body = Buffer.concat([prefix, bytes, Buffer.from("\r\n--" + boundary + "--\r\n")]);
  return new Request(root + "/assets", { method: "POST", headers: { cookie, "content-type": "multipart/form-data; boundary=" + boundary }, body: new Uint8Array(body) });
}

describe("A2 私有上传与播放", () => {
  it.runIf(available)("签发会话、导入带音频视频、按字节私有读取、验证引用后清理", async () => {
    const temp = mkdtempSync(join(tmpdir(), "a2-video-routing-"));
    vi.stubEnv("A2_DATA_DIR", join(temp, "private"));
    vi.stubEnv("SHOP_DATA_DIR", join(temp, "shops"));
    try {
      const draft = createShop("manager", { name: "视频上传门店", category: "hotel" });
      const shop = saveShop("manager", draft.merchant.id, { ...draft, status: "active", enabledApps: ["a2"] });
      const cardId = shop.cards[0].cardId;
      const guest = async () => (await library(new Request(root + "/library?cardId=" + cardId))).headers.get("set-cookie")!.split(";")[0];
      const first = await guest(), second = await guest();
      const input = join(temp, "input.mp4");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=green:s=128x192:r=24", "-f", "lavfi", "-i", "sine=frequency=220", "-t", "1", "-c:v", "libx264", "-c:a", "aac", input]);
      const posted = await upload(fileRequest(readFileSync(input), "phone.mov", first));
      expect(posted.status, await posted.clone().text()).toBe(201);
      const { asset } = await posted.json();
      expect(asset).toMatchObject({ kind: "video", width: 128, height: 192, durationFrames: 30 });
      const context = { params: Promise.resolve({ id: asset.id }) };
      const cookieReq = (cookie: string, method = "GET") => new Request(root + "/assets/" + asset.id, { method, headers: { cookie, Range: "bytes=0-11" } });
      const partial = await media(cookieReq(first), context);
      expect(partial.status).toBe(206);
      expect(Buffer.from(await partial.arrayBuffer()).toString("ascii", 4, 8)).toBe("ftyp");
      expect((await media(cookieReq(second), context)).status).toBe(404);
      const image = join(temp, "photo.png");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=orange:s=160x100", "-frames:v", "1", "-threads", "1", image]);
      const photo = await upload(fileRequest(readFileSync(image), "photo.png", first));
      expect(photo.status).toBe(201);
      const { asset: imageAsset } = await photo.json();
      expect(imageAsset).toMatchObject({ kind: "image", width: 160, height: 100, durationFrames: null });
      const imageResult = await media(new Request(root + imageAsset.url, { headers: { cookie: first } }), { params: Promise.resolve({ id: imageAsset.id }) });
      expect(imageResult.headers.get("content-type")).toBe("image/webp");
      expect(Buffer.from(await imageResult.arrayBuffer()).toString("ascii", 8, 12)).toBe("WEBP");
      expect((await upload(fileRequest(Buffer.from("bad file"), "fake.mp4", first))).status).toBe(415);
      const record = await save(new Request(root + "/library", {
        method: "POST", headers: { cookie: first }, body: JSON.stringify({ kind: "work", cardId, name: "短片",
          platform: "douyin", shots: [{ id: "one", assetId: asset.id, startFrame: 5, durationFrames: 20,
            text: "开场", fit: "cover", muted: false, replaceable: true }] }),
      }));
      expect(record.status).toBe(200);
      expect((await remove(cookieReq(first, "DELETE"), context)).status).toBe(409);
      const { record: saved } = await record.json();
      expect((await removeRecord(cookieReq(first, "DELETE"), { params: Promise.resolve({ id: saved.id }) })).status).toBe(204);
      expect((await remove(cookieReq(first, "DELETE"), context)).status).toBe(204);
      expect((await media(cookieReq(first), context)).status).toBe(404);
    } finally { vi.unstubAllEnvs(); rmSync(temp, { recursive: true, force: true }); }
  }, 30_000);
});
