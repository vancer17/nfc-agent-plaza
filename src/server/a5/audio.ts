/** 小禾语音访问边界。识别与合成分别计数，浏览器只能播放对应通话的最近一次有效回答。 */
import { getServerRuntimeConfig } from "@/config/runtime";
import { speechParts } from "@/domain/a5/speech";
import { RequestError } from "@/server/request";
import { withShopDb, transaction } from "@/server/shops/database";
import { authorizeAudio } from "./session";
import { recognize, synthesize } from "./voice-provider";
import { tuneVoice } from "./voice-tune";

const busy = new Map<string, number>();
const publicAudio = new Map<string, Buffer>();

/** 只缓存公开资料原文对应的音频，限量约 16 MiB，重启时清空。 */
function remember(key: string, sound: Buffer): void {
  if (sound.length > 512 * 1024) return;
  if (publicAudio.size >= 32) {
    const first = publicAudio.keys().next().value;
    if (first !== undefined) publicAudio.delete(first);
  }
  publicAudio.set(key, sound);
}

/** 对每通电话和每家店分别计费，语音识别与整轮播报各有一份限额，失败尝试也消耗额度。 */
function reserve(shop: string, call: string, type: "asr" | "tts") {
  const { voiceEnabled, apiKey, maxConcurrent, maxTurns, dailyTurns } = getServerRuntimeConfig().ai.a5;
  if (!voiceEnabled || !apiKey) throw new RequestError(503, "本店暂时只提供文字接待。");
  const count = busy.get(shop) ?? 0;
  if (count >= maxConcurrent) throw new RequestError(429, "语音繁忙，请稍后再试。");
  const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  withShopDb(db => transaction(db, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS a5_voice_usage (
      scope TEXT NOT NULL, mode TEXT NOT NULL, day TEXT NOT NULL, used INTEGER NOT NULL,
      PRIMARY KEY(scope, mode));
      CREATE INDEX IF NOT EXISTS a5_voice_expiry ON a5_voice_usage(day)`);
    db.prepare("DELETE FROM a5_voice_usage WHERE day<?").run(day);
    const debit = db.prepare(`INSERT INTO a5_voice_usage(scope,mode,day,used) VALUES(?,?,?,1)
      ON CONFLICT(scope,mode) DO UPDATE SET day=excluded.day,used=used+1 WHERE used<?`);
    if (!debit.run("shop/" + shop, type, day, dailyTurns).changes ||
        !debit.run("call/" + call, type, day, maxTurns).changes) {
      throw new RequestError(429, "已到语音使用上限，可以继续文字咨询。");
    }
  }));
  busy.set(shop, count + 1);
  return {
    apiKey,
    /** 上传结束或音频队列退出后释放并发槽位。 */
    release() {
      const current = busy.get(shop) ?? 0;
      if (current <= 1) busy.delete(shop);
      else busy.set(shop, current - 1);
    },
  };
}

/** 只向识别服务提示本次授权的公开专名，返回前再校验门店及凭据。 */
export async function listen(request: Request, call: string, pcm: Buffer): Promise<string> {
  const { shopId, names } = authorizeAudio(request, call, "asr");
  const lease = reserve(shopId, call, "asr");
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(14000)]);
    const start = Date.now();
    const text = await recognize(pcm, lease.apiKey, signal, names);
    authorizeAudio(request, call, "asr");
    console.info("[A5] 语音识别完成", { ms: Date.now() - start, audioMs: Math.round(pcm.length / 32) });
    return text;
  } finally { lease.release(); }
}

/** 第一句可播时便发送。后续每句在发送前重新验证轮次和发布状态，断开立即取消在途合成。 */
export function speak(request: Request, call: string, turn: number): Response {
  const { shopId, pointId, version, reply, publicReplies } = authorizeAudio(request, call, "tts", turn);
  if (reply.length > 300) throw new RequestError(422, "这段信息较长，请查看文字。");
  const parts = speechParts(reply);
  const cacheable = publicReplies.includes(reply);
  const cancel = new AbortController();
  const signal = AbortSignal.any([request.signal, cancel.signal, AbortSignal.timeout(28000)]);
  const lease = reserve(shopId, call, "tts");
  const stream = new ReadableStream<Uint8Array>({
    /** 一句一帧，首四字节是小端 WAV 长度。 */
    async start(controller) {
      try {
        let hit = 0, chars = 0, first = 0;
        const start = Date.now();
        for (const part of parts) {
          signal.throwIfAborted();
          const key = JSON.stringify([shopId, pointId, version, part]);
          let sound = cacheable ? publicAudio.get(key) : undefined;
          if (sound) hit++;
          else {
            chars += part.length;
            const pcm = await synthesize(part, lease.apiKey, signal);
            sound = await tuneVoice(pcm, signal);
          }
          signal.throwIfAborted();
          authorizeAudio(request, call, "tts", turn);
          if (cacheable) remember(key, sound);
          const prefix = Buffer.alloc(4);
          prefix.writeUInt32LE(sound.length);
          controller.enqueue(Buffer.concat([prefix, sound]));
          if (!first) first = Date.now() - start;
        }
        console.info("[A5] 播报生成完成", { firstMs: first, ms: Date.now() - start, cached: hit, characters: chars });
        controller.close();
      } catch {
        if (!cancel.signal.aborted) controller.error(new Error("语音已停止。"));
      } finally { lease.release(); }
    },
    /** 播放端打断，结束本轮的网络请求与调音。 */
    cancel() { cancel.abort(); },
  });
  return new Response(stream, { headers: { "Content-Type": "application/octet-stream", "X-Accel-Buffering": "no" } });
}
