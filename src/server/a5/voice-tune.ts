/** 小禾的实时短句调音。用有界的音高采样近似原型的离线曲线，FFmpeg 负责抗混叠、节奏与均衡。 */
import { spawn } from "node:child_process";

const rate = 24000;

/** 对 24 ms 帧估计周期，降低高音处的提升量。弱相关帧保留轻微变化以免放大齿音。 */
function pitchShift(input: Int16Array, offset: number): number {
  let peak = 0;
  let period = 0;
  for (let lag = 32; lag <= 157; lag++) {
    let sum = 0;
    let power = 0;
    for (let i = offset; i < offset + 384; i += 4) {
      const a = input[i], b = input[i + lag];
      sum += a * b;
      power += a * a + b * b;
    }
    const confidence = 2 * sum / (power + 100000);
    if (confidence > peak) {
      peak = confidence;
      period = lag;
    }
    if (peak > 0.82 && confidence < peak - 0.02) break;
  }
  if (peak < 0.52) return 0.0055;
  const hz = 21000 / period;
  const notes = [150, 230, 315, 360, 400, 450, 530, 680];
  const lift = [0.036, 0.061, 0.073, 0.063, 0.04, 0.013, 0, 0];
  const i = Math.max(1, notes.findIndex(value => value >= hz));
  const f = (hz - notes[i - 1]) / (notes[i] - notes[i - 1]);
  const gain = lift[i - 1] + f * (lift[i] - lift[i - 1]);
  return 0.46 * gain - Math.min(1, Math.max(0, (hz - 370) / 100)) * 0.033;
}

/** 以平滑的速度曲线做插值，用单次 FFmpeg 进程处理其余滤镜。 */
function shapePitch(pcm: Buffer): Buffer {
  const src = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length));
  const out = Buffer.allocUnsafe(Math.ceil(src.length * 1.06) * 2);
  let step = 1, target = 1, count = 0;
  for (let pos = 0; pos < src.length - 1; pos += step) {
    const i = Math.floor(pos);
    if (count % 240 === 0 && i + 544 < src.length) target = 1 + pitchShift(src, i);
    step += (target - step) / 720;
    const sample = src[i] + (pos - i) * (src[i + 1] - src[i]);
    out.writeInt16LE(Math.round(sample), count++ * 2);
  }
  return out.subarray(0, count * 2);
}

/** 包装浏览器可直接解码的 24 kHz、16 位单声道 WAV，按实测响度调平且不削波。 */
function wav(pcm: Buffer, report: string): Buffer {
  const integrated = Number([...report.matchAll(/I:\s+(-?[\d.]+) LUFS/g)].at(-1)?.[1]);
  const peak = Number([...report.matchAll(/Peak:\s+(-?[\d.]+) dBFS/g)].at(-1)?.[1]);
  if (!pcm.length || !Number.isFinite(integrated + peak)) throw new Error("未能生成有效语音。");
  const gain = 10 ** (Math.min(-21.5 - integrated, -1.55 - peak, 12) / 20);
  const audio = Buffer.alloc(44 + pcm.length);
  audio.write("RIFF");
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write("WAVEfmt ", 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(rate, 24);
  audio.writeUInt32LE(rate * 2, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(pcm.length, 40);
  for (let i = 0; i < pcm.length; i += 2) {
    const fade = Math.min(1, i / 240, (pcm.length - i - 2) / 960);
    const value = Math.round(pcm.readInt16LE(i) * gain * fade);
    audio.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i + 44);
  }
  return audio;
}

/** 只处理受限长度的百炼 PCM，取消时终止进程。短句留足停顿，长句略加快。 */
export async function tuneVoice(pcm: Buffer, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  const shaped = shapePitch(pcm);
  const tempo = (1.04 + Math.min(0.13, pcm.length / (rate * 2) * 0.011)) / 0.875;
  const chain = [
    "asetrate=21000", "aresample=24000:resampler=soxr:precision=28", "atempo=" + tempo.toFixed(5),
    "equalizer=f=3550:t=q:w=0.9:g=-2.35", "treble=f=6500:g=-2",
    "equalizer=f=1200:t=q:w=1.1:g=0.12", "equalizer=f=3120:t=q:w=1.18:g=-1.95",
    "treble=f=5970:g=-1.18", "ebur128=peak=true:framelog=verbose",
  ];
  const { data, log } = await new Promise<{ data: Buffer; log: string }>((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-hide_banner", "-nostdin", "-nostats", "-threads", "1", "-filter_threads", "1", "-f", "s16le",
      "-ar", "24000", "-ac", "1", "-i", "-", "-af", chain.join(","), "-f", "s16le", "-",
    ], { signal, timeout: 5000, env: { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV } });
    const audio: Buffer[] = [];
    let log = "";
    child.stdout.on("data", (chunk: Buffer) => audio.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => { log = (log + chunk.toString()).slice(-4096); });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.once("close", code => {
      if (code !== 0) reject(new Error("语音处理失败。"));
      else resolve({ data: Buffer.concat(audio), log });
    });
    child.stdin.end(shaped);
  });
  return wav(data, log);
}
