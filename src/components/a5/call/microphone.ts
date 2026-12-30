/**
 * 顾客端语音分段。原始音频只在当前页面的内存中短时保存，静音和过长片段不会上传。
 */
interface Listener {
  /** 检出近端语音，用户可以在小禾讲话期间直接打断。 */
  start: () => void;
  /** 连续静音确认一句结束，提交完整的 16 kHz 原始 PCM。 */
  finish: (body: ArrayBuffer) => void;
  /** 超长录音不能截断后直接触发操作。 */
  overflow: () => void;
}

/** 检测单个麦克风的语音片段。20 毫秒为一帧，保留短前导以免漏掉首字。 */
export function makeDetector(listener: Listener) {
  const frames: Float32Array[] = [];
  let started = false;
  let discard = false;
  let loud = 0;
  let quiet = 0;
  let noise = 0.003;

  /** 取消录音或切换对话时清空这一句，不修改已估计的环境噪声。 */
  function clear(): void {
    frames.length = 0;
    started = discard = false;
    loud = quiet = 0;
  }

  /** 消费一帧，外放时提高音量和持续时间要求，并由系统回声消除做第一层过滤。 */
  function feed(frame: Float32Array, playback: boolean): void {
    let sum = 0;
    for (const sample of frame) sum += sample * sample;
    const level = Math.sqrt(sum / frame.length);
    const threshold = Math.max(playback ? 0.035 : 0.009, 3.2 * noise);
    const voiced = level >= threshold;
    if (!started && !playback && !voiced) noise += (Math.min(0.02, level) - noise) * 0.03;
    if (!discard) frames.push(frame);
    if (!started) {
      if (frames.length > 17) frames.shift();
      loud = voiced ? loud + 1 : 0;
      if (loud < (playback ? 8 : 4)) return;
      started = true;
      listener.start();
      return;
    }
    quiet = voiced ? 0 : quiet + 1;
    if (frames.length >= 950) {
      discard = true;
      frames.length = 0;
      listener.overflow();
    }
    if (quiet < 31) return;
    if (!discard) {
      const pcm = new ArrayBuffer(frames.length * 320 * 2);
      const samples = new DataView(pcm);
      let offset = 0;
      for (const part of frames) {
        for (const sample of part) {
          samples.setInt16(offset, Math.min(32767, Math.max(-32768, sample * 32768)), true);
          offset += 2;
        }
      }
      clear();
      listener.finish(pcm);
    } else clear();
  }
  return { feed, clear };
}

interface MicrophoneEvents extends Listener {
  playing: () => boolean;
  lost: () => void;
}

/** 申请麦克风并搭建采集图。取消挂起的授权时，迟到的媒体轨道也会立即关闭。 */
export async function capture(context: AudioContext, events: MicrophoneEvents, signal: AbortSignal) {
  if (!navigator.mediaDevices?.getUserMedia || !context.audioWorklet) {
    throw new Error("使用麦克风需要 HTTPS 和支持语音的浏览器，可继续打字。");
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    video: false,
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const detector = makeDetector(events);
  let tap: AudioWorkletNode | undefined;
  let source: MediaStreamAudioSourceNode | undefined;

  /** 挂断、失焦、用户静音或设备断开时，释放全部采集资源。 */
  function disconnect(): void {
    for (const track of stream.getTracks()) {
      track.onended = null;
      track.stop();
    }
    source?.disconnect();
    tap?.disconnect();
    tap?.port.close();
    detector.clear();
    signal.removeEventListener("abort", disconnect);
  }
  signal.addEventListener("abort", disconnect, { once: true });
  try {
    signal.throwIfAborted();
    await context.audioWorklet.addModule("/a5/mic.js");
    signal.throwIfAborted();
    tap = new AudioWorkletNode(context, "xiaohe-mic");
    tap.port.onmessage = (event: MessageEvent<Float32Array>) => {
      if (!signal.aborted) detector.feed(event.data, events.playing());
    };
    tap.onprocessorerror = events.lost;
    for (const track of stream.getAudioTracks()) track.onended = events.lost;
    source = context.createMediaStreamSource(stream);
    const high = context.createBiquadFilter();
    high.type = "highpass";
    high.frequency.value = 95;
    const low = context.createBiquadFilter();
    low.type = "lowpass";
    low.frequency.value = 7200;
    source.connect(high).connect(low).connect(tap).connect(context.destination);
    return detector.clear;
  } catch (error) {
    disconnect();
    throw error;
  }
}
