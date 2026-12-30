/**
 * 小禾麦克风采集处理器。由 AudioWorklet 加载，运行时提供采样率和消息端口。
 * 宿主在输入端滤除高频，这里用跨帧累加直接下采样成 16 kHz 单声道的 20 毫秒帧。
 */
class XiaoheMic extends AudioWorkletProcessor {
  position = 0;
  total = 0;
  used = 0;
  frame = new Float32Array(320);
  cursor = 0;

  /**
   * 只向页面传递人声候选，输出保持静音，避免麦克风信号回放。
   * @param {Float32Array[][]} inputs
   * @returns {boolean}
   */
  process(inputs) {
    const samples = inputs[0]?.[0];
    if (!samples) return true;
    for (const sample of samples) {
      this.total += sample;
      this.used++;
      this.position += 16000;
      if (this.position < sampleRate) continue;
      this.position -= sampleRate;
      this.frame[this.cursor++] = this.total / this.used;
      this.total = this.used = 0;
      if (this.cursor === this.frame.length) {
        this.port.postMessage(this.frame, [this.frame.buffer]);
        this.frame = new Float32Array(320);
        this.cursor = 0;
      }
    }
    return true;
  }
}
registerProcessor("xiaohe-mic", XiaoheMic);
