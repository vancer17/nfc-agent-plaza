// @vitest-environment node
/** 音频入口以真实门店数据库验证授权、限流和逐句撤回。替换外部语音服务，不上传测试内容。 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, beforeEach, afterEach, vi } from "vitest";
import { POST as audio } from "@/app/api/a5/speech/route";
import { POST as voice } from "@/app/api/a5/voice/route";
import { createShop, saveShop } from "@/server/shops/store";
import { readSettings, updateSettings } from "./profile";
import { openCall, beginTurn, confirmTurn, readState } from "./session";
import { synthesize, recognize } from "./voice-provider";

vi.mock("./voice-provider", () => ({
  synthesize: vi.fn(async () => Buffer.alloc(80)),
  recognize: vi.fn(async () => "什么时候开放？"),
}));
vi.mock("./voice-tune", () => ({ tuneVoice: vi.fn(async (pcm: Buffer) => pcm) }));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "a5-audio-"));
  const config = join(dir, "plaza.yaml");
  writeFileSync(config, JSON.stringify({ ai: { a5: { dailyTurns: 2 } } }));
  vi.stubEnv("PLAZA_CONFIG_FILE", config);
  vi.stubEnv("SHOP_DATA_DIR", dir);
  vi.stubEnv("ALIBABA_API_KEY", "fixture");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** 使用临时公开门店、真实匿名凭据与成功提交的一段公开回答。 */
function prepare() {
  const initial = createShop("operator", { name: "桥边书房", category: "other" });
  const id = initial.merchant.id;
  const shop = saveShop("operator", id, { ...initial, status: "active" });
  const settings = readSettings("operator", id);
  const reply = "周一到周五开放。请在前台登记。";
  updateSettings("operator", id, { ...settings, publish: true, profile: { ...settings.profile, introduction: reply } });
  const entry = { cardId: shop.cards[0].cardId };
  const base = "https://shop.test/api/a5/";
  const call = openCall(new Request(base), entry);
  const { callId } = call.body;
  const cookie = call.cookie!.split(";")[0];
  const req = new Request(base, { headers: { cookie } });
  const turn = { callId, turn: 1, action: { kind: "ask" as const, text: "什么时候开放？" } };
  const { conversation } = beginTurn(req, turn);
  confirmTurn(req, turn, { ...conversation, result: { ...conversation.result, turn: 1, reply } });
  return {
    interrupt: () => readState(req, callId, 1),
    play: (extra = {}, token = cookie) => audio(new Request(base + "speech", {
      method: "POST", headers: { cookie: token }, body: JSON.stringify({ callId, turn: 1, ...extra }),
    })),
    hear: (size = 6400) => voice(new Request(base + "voice?callId=" + callId, {
      method: "POST", headers: { cookie, "content-type": "application/octet-stream" }, body: new Uint8Array(size),
    })),
  };
}

it("拒绝任意文本、错轮次与其他访客，逐句播放的公开原文可以复用", async () => {
  const { play } = prepare();
  expect((await play({ text: "代读其他内容" })).status).toBe(422);
  expect((await play({ turn: 2 })).status).toBe(409);
  expect((await play({}, "")).ok).toBe(false);
  expect(synthesize).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++) {
    const result = await play();
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toContain("no-store");
    const data = Buffer.from(await result.arrayBuffer());
    expect(data.readUInt32LE(0)).toBe(80);
    expect(data.readUInt32LE(84)).toBe(80);
  }
  expect(synthesize).toHaveBeenCalledTimes(2);
  expect((await play()).status).toBe(429);
});

it("商店核准的专名进入识别，费用和时长受限", async () => {
  const { hear } = prepare();
  expect((await hear(640002)).status).toBe(413);
  expect((await hear(3201)).status).toBe(422);
  expect(await (await hear()).json()).toMatchObject({ text: "什么时候开放？" });
  expect(vi.mocked(recognize).mock.calls[0][3]).toEqual(["桥边书房"]);
  expect((await hear()).status).toBe(200);
  expect((await hear()).status).toBe(429);
});

it("发音期间打断，本次及后续重播都无法获得旧音频", async () => {
  const { interrupt, play } = prepare();
  vi.mocked(synthesize).mockImplementationOnce(async () => {
    interrupt();
    return Buffer.alloc(80);
  });
  const response = await play();
  await expect(response.arrayBuffer()).rejects.toThrow();
  expect((await play()).status).toBe(409);
});
