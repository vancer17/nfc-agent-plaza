/** 小禾对接百炼语音。云端只接收当次人声或待播文本，服务端凭据和云端错误均不返回浏览器。 */
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { RequestError } from "../request.ts";

const unavailable = "暂时无法使用语音，可以继续打字。";

/** 每次只识别浏览器已检测到的一句话。只拼接供应商标记为最终的文本，断开时释放会话。 */
export function recognize(pcm: Buffer, key: string, signal: AbortSignal, names: string[] = []): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = new WebSocket("wss://dashscope.aliyuncs.com/api-ws/v1/inference", {
      headers: { Authorization: "Bearer " + key }, handshakeTimeout: 6000, maxPayload: 1024 * 1024,
    });
    const task = randomUUID();
    const sentences = new Map<number, string>();
    let closed = false;
    /** 成功、异常、取消走同一退出路径，避免半截转写触发意向更新。 */
    function stop(result?: string) {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", cancel);
      socket.terminate();
      if (result === undefined) reject(new RequestError(503, unavailable));
      else if (!result.trim()) reject(new RequestError(422, "没听清楚，请再说一次。"));
      else resolve(result.trim());
    }
    /** 拒绝所有未收到完成事件的识别。 */
    function cancel() { stop(); }
    signal.addEventListener("abort", cancel, { once: true });
    socket.on("error", cancel);
    socket.on("close", cancel);
    /** 供应商按任务 ID 区分启动和结束事件。 */
    function command(action: string, data: object) {
      socket.send(JSON.stringify({ header: { action, task_id: task, streaming: "duplex" }, payload: { ...data, input: {} } }));
    }
    socket.once("open", () => command("run-task", {
      task_group: "audio", task: "asr", function: "recognition",
      model: "qwen-audio-3.1-asr-flash-streaming", parameters: {
        format: "pcm", sample_rate: 16000,
        vocabulary: Object.fromEntries(["小禾", ...names].filter(name => /^[\p{L}0-9 ]{2,12}$/u.test(name)).slice(0, 100).map(name => [name, 4])),
      },
    }));
    socket.on("message", raw => {
      if (closed) return;
      try {
        const { header, payload } = JSON.parse(raw.toString());
        if (header.task_id !== task) return cancel();
        switch (header.event) {
          case "task-started":
            for (let offset = 0; offset < pcm.length; offset += 3200) socket.send(pcm.subarray(offset, offset + 3200));
            command("finish-task", {});
            break;
          case "result-generated": {
            const sentence = payload.output.sentence;
            if (sentence.sentence_end && typeof sentence.text === "string") {
              sentences.set(sentence.sentence_id ?? sentence.begin_time, sentence.text);
            }
            break;
          }
          case "task-finished": stop([...sentences.values()].join("")); break;
          case "task-failed": cancel(); break;
        }
      } catch { cancel(); }
    });
  });
}

/** 按本句的表达需求给出表演提示。固定音色与 0.4.3 相同，提示中不插入门店或顾客原文。 */
function direction(text: string, greeting: boolean): string {
  const style = "降低音调，口腔放松、声音柔软，甜糯而轻松，句尾往下收，在中低音区自然说话。生活化的普通话口语，像坐在桌边对朋友说话，自然流畅、轻松亲切，中等语速，句子之间自然连贯。";
  if (greeting) return style + "像朋友进门，自然地笑着问候，把嗨你好呀我是小禾连在一起轻快地说，后半句轻声好奇地问，尾音轻柔落下。";
  if (/[？?]$/u.test(text)) return style + "像耐心听完后轻声确认，好奇又温柔，不要拔高声音。";
  if (/\d/u.test(text)) return style + "平静自然地解释，读到数字时放慢一点，读清单位，尾音轻轻收住。";
  return style + "根据话意自然停顿。介绍时带着一点笑意，遇到困难时认真、安静地回应，不要用播音腔。";
}

/** 将一个完整自然句合成为单声道 PCM。只接受完整的结束事件，拒绝异常大小的响应。 */
export async function synthesize(text: string, key: string, signal: AbortSignal, greeting = false): Promise<Buffer> {
  const response = await fetch("https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer", {
    method: "POST", redirect: "error", signal, cache: "no-store",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json", "X-DashScope-SSE": "enable" },
    body: JSON.stringify({
      model: "qwen-audio-3.1-tts-flash",
      input: { text, instruction: direction(text, greeting), voice: "longpaopao_v3.1", format: "pcm", sample_rate: 24000, word_timestamp_enabled: true },
    }),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new RequestError(503, unavailable);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const audio: Buffer[] = [];
  let length = 0;
  let pending = "";
  let complete = false;
  try {
    while (!complete) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 4 * 1024 * 1024) throw new RequestError(502, unavailable);
      const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:") || line.slice(5).trim() === "[DONE]") continue;
        const event = JSON.parse(line.slice(5));
        if (event.code) throw new RequestError(503, unavailable);
        const part = event.output?.audio?.data;
        if (typeof part === "string") audio.push(Buffer.from(part, "base64"));
        if (event.output?.finish_reason === "stop") complete = true;
      }
    }
  } finally { await reader.cancel().catch(() => {}); }
  const pcm = Buffer.concat(audio);
  if (!complete || !pcm.length || pcm.length % 2) throw new RequestError(502, unavailable);
  return pcm;
}
