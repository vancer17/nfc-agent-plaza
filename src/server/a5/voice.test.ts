/** 离线回归通用接待音频。用真实文件校验采样率与播放容器，供应商响应用本地片段代替。 */
import { readFileSync } from "node:fs";
import { expect, it, vi, afterEach } from "vitest";
import { speechParts } from "@/domain/a5/speech";
import { getServerRuntimeConfig, plazaConfigFileSchema } from "@/config/runtime";
import { synthesize } from "./voice-provider";
import { tuneVoice } from "./voice-tune";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("独立配额可关闭店长语音，配置中不能混入凭据", () => {
  expect(plazaConfigFileSchema.parse({ ai: { a5: { voiceEnabled: false } } }).ai.a5.voiceEnabled).toBe(false);
  expect(plazaConfigFileSchema.safeParse({ ai: { a5: { apiKey: "x" } } }).success).toBe(false);
  vi.stubEnv("ALIBABA_API_KEY", "shared");
  vi.stubEnv("A5_API_KEY", "manager");
  expect(getServerRuntimeConfig().ai.a5.apiKey).toBe("manager");
  expect(getServerRuntimeConfig().ai.a1.apiKey).toBe("shared");
});

it("接待文本按完整句子切分，保留小数与计价单位并限制请求次数", () => {
  expect(speechParts("好的！这项是 19.50 元/小时。需要看看其他项目吗？")).toEqual([
    "好的！这项是 19.50 元/小时。", "需要看看其他项目吗？",
  ]);
  const text = "欢迎光临本店。".repeat(6);
  expect(speechParts(text)).toHaveLength(4);
  expect(speechParts(text).join("")).toBe(text);
});

it("只接收完整合成结果，拒绝供应商截断的流", async () => {
  const chunk = 'data: {"output":{"audio":{"data":"AAE="}}}\n\n';
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(chunk))
    .mockResolvedValueOnce(new Response(chunk + 'data: {"output":{"finish_reason":"stop"}}\n\n')));
  const signal = AbortSignal.timeout(3000);
  await expect(synthesize("欢迎光临", "test", signal)).rejects.toMatchObject({ status: 502 });
  expect(await synthesize("欢迎光临", "test", signal)).toEqual(Buffer.from([0, 1]));
});

it("浏览器可以按定稿格式解码问候语与动态短句，打断后不再调音", async () => {
  const hello = readFileSync("public/audio/a5/hello.wav");
  const pcm = hello.subarray(44, 48044);
  const wav = await tuneVoice(pcm, AbortSignal.timeout(5000));
  for (const audio of [hello, wav]) {
    expect(audio.toString("ascii", 0, 4)).toBe("RIFF");
    expect(audio.readUInt32LE(24)).toBe(24000);
    expect(audio.readUInt16LE(22)).toBe(1);
    expect(audio.readUInt16LE(34)).toBe(16);
    expect(audio.readUInt32LE(40)).toBe(audio.length - 44);
  }
  await expect(tuneVoice(pcm, AbortSignal.abort())).rejects.toThrow();
});
