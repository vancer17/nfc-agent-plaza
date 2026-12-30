/**
 * 小禾语音播放。二进制数据只接受服务器按句封装的有界 WAV，字幕和动作在实际起播时切换。
 */
import { speechParts } from "@/domain/a5/speech";

/** 通用问候与预录版本同步，其他回答只读本轮服务端结果。 */
export const GREETING = "嗨，你好呀！我是小禾。有什么想问我的？";

/** 解析任意网络分片，每段以小端四字节标注字节长度。 */
export async function* splitWav(stream: ReadableStream<Uint8Array>): AsyncGenerator<ArrayBuffer> {
  const reader = stream.getReader();
  const header = new Uint8Array(4);
  let wave: Uint8Array<ArrayBuffer> | null = null;
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      let pos = 0;
      while (pos < value.length) {
        const target = wave ?? header;
        const count = Math.min(target.byteLength - offset, value.byteLength - pos);
        target.set(value.subarray(pos, pos + count), offset);
        offset += count;
        pos += count;
        if (offset < target.byteLength) continue;
        offset = 0;
        if (wave) {
          yield wave.buffer;
          wave = null;
        } else {
          const size = new DataView(header.buffer).getUint32(0, true);
          if (size < 44 || size > 4 * 1024 * 1024) throw new Error("语音长度异常");
          wave = new Uint8Array(size);
        }
      }
    }
    if (offset || wave) throw new Error("语音响应未完整接收");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** 单次通话持有一个播放上下文。中断时立即停止音源，挂断时关闭设备。 */
export class Speaker {
  private context?: AudioContext;
  private analyser?: AnalyserNode;
  private samples = new Float32Array(512);
  private source?: AudioBufferSourceNode;
  private settled = 0;

  /** 从用户手势恢复浏览器音频权限，麦克风也使用这个时钟。 */
  unlock(): AudioContext {
    if (!this.context || this.context.state === "closed") {
      this.context = new AudioContext();
      this.analyser = this.context.createAnalyser();
      this.analyser.fftSize = this.samples.length;
      this.analyser.connect(this.context.destination);
    }
    if (this.context.state !== "running") void this.context.resume().catch(() => {});
    return this.context;
  }

  /** 允许外放停止后有短暂的回声尾音。 */
  playing = (): boolean => !!this.source || performance.now() < this.settled;

  /** 根据播放波形驱动口型；只有正在播放的声音影响角色。 */
  energy = (): number => {
    if (!this.analyser || !this.source) return 0;
    this.analyser.getFloatTimeDomainData(this.samples);
    let sum = 0;
    for (const sample of this.samples) sum += sample * sample;
    return Math.min(1, Math.sqrt(sum / this.samples.length) * 6.7);
  };

  /** 播放完整的一句；网络断开或用户发起另一轮时，旧声不得复活。 */
  private async play(buffer: ArrayBuffer, signal: AbortSignal, onStart: () => void): Promise<void> {
    const context = this.context;
    const analyser = this.analyser;
    if (!context || !analyser) throw new Error("当前浏览器无法播放声音");
    const decoded = await context.decodeAudioData(buffer);
    signal.throwIfAborted();
    if (context.state !== "running") throw new Error("音频未解锁");
    const source = context.createBufferSource();
    source.buffer = decoded;
    source.connect(analyser);
    this.source = source;
    await new Promise<void>((resolve) => {
      /** 停播不能等待下一次网络事件。 */
      const stop = (): void => source.stop();
      source.onended = () => {
        signal.removeEventListener("abort", stop);
        source.disconnect();
        if (this.source === source) {
          this.source = undefined;
          this.settled = performance.now() + 260;
        }
        resolve();
      };
      signal.addEventListener("abort", stop, { once: true });
      source.start();
      onStart();
    });
    signal.throwIfAborted();
  }

  /** 预录开场和动态回复都由用户的触控或语音中断。 */
  async speak(callId: string, turn: number, text: string, signal: AbortSignal, caption: (part: string) => void): Promise<void> {
    if (turn === 0) {
      const response = await fetch("/audio/a5/hello.wav", { signal });
      if (!response.ok) throw new Error("开场语音加载失败");
      return this.play(await response.arrayBuffer(), signal, () => caption(GREETING));
    }
    const parts = speechParts(text);
    const response = await fetch("/api/a5/speech", {
      method: "POST", signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callId, turn }),
    });
    if (!response.ok || !response.body) throw new Error("语音暂不可用");
    let n = 0;
    for await (const chunk of splitWav(response.body)) {
      signal.throwIfAborted();
      const part = parts[n++];
      if (!part) throw new Error("语音段数异常");
      await this.play(chunk, signal, () => caption(part));
    }
    if (n !== parts.length) throw new Error("语音响应未完整接收");
  }

  /** 挂断时释放浏览器的播放与采集图。 */
  close(): void {
    if (this.context?.state !== "closed") void this.context?.close().catch(() => {});
    this.context = this.analyser = this.source = undefined;
  }
}
