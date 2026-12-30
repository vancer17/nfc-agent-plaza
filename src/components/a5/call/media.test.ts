/**
 * 麦克风和播报帧边界。只用合成波形测试，不采集或持久保存顾客语音。
 */
import { expect, test, vi } from "vitest";
import { makeDetector } from "./microphone";
import { splitWav } from "./speaker";

/** 连续推入指定数量的 20ms 采样块，模拟麦克风和播放状态。 */
function pump(detector: ReturnType<typeof makeDetector>, frames: number, level: number, playing = false): void {
  const signal = new Float32Array(320).fill(level);
  for (let i = 0; i < frames; i++) detector.feed(signal, playing);
}

test("外放漏音和短促噪声不会打断，持续说话可在播放期间中断并保留前导音", () => {
  const events = { start: vi.fn(), finish: vi.fn(), overflow: vi.fn() };
  const detector = makeDetector(events);
  pump(detector, 80, 0.02, true);
  pump(detector, 4, 0.15, true);
  pump(detector, 15, 0, true);
  expect(events.start).not.toHaveBeenCalled();
  pump(detector, 8, 0.125, true);
  expect(events.start).toHaveBeenCalledTimes(1);
  pump(detector, 40, 0.125);
  pump(detector, 30, 0);
  expect(events.finish).not.toHaveBeenCalled();
  pump(detector, 1, 0);
  expect(events.finish).toHaveBeenCalledTimes(1);
  const pcm = new DataView(events.finish.mock.calls[0][0]);
  expect(pcm.byteLength).toBe((17 + 40 + 31) * 320 * 2);
  expect(pcm.getInt16(9 * 320 * 2, true)).toBe(4096);
});

test("超长或已取消的录音不提交半句，静音结束后可重新说话", () => {
  const events = { start: vi.fn(), finish: vi.fn(), overflow: vi.fn() };
  const detector = makeDetector(events);
  pump(detector, 20, 0.1);
  detector.clear();
  pump(detector, 1300, 0.1);
  pump(detector, 50, 0);
  expect(events.overflow).toHaveBeenCalledOnce();
  expect(events.finish).not.toHaveBeenCalled();
  pump(detector, 20, 0.1);
  pump(detector, 50, 0);
  expect(events.finish).toHaveBeenCalledOnce();
});

/** 模拟响应按任意边界拆成多个网络分片。 */
async function read(input: Uint8Array[]): Promise<number[]> {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of input) controller.enqueue(chunk);
      controller.close();
    },
  });
  const values: number[] = [];
  for await (const buffer of splitWav(stream)) values.push(new Uint8Array(buffer)[0]);
  return values;
}

test("语音长度前缀与载荷跨分片，完整句仍按顺序交付", async () => {
  const bytes = new Uint8Array(112);
  bytes.set([49, 0, 0, 0, 6]);
  bytes.set([55, 0, 0, 0, 9], 53);
  for (let i = 1; i < bytes.length; i++) {
    expect(await read([bytes.subarray(0, i), bytes.subarray(i)])).toEqual([6, 9]);
  }
});

test("丢失的后半句或异常长度不会生成可播放数据", async () => {
  await expect(read([Uint8Array.of(10, 0)])).rejects.toThrow("完整");
  await expect(read([Uint8Array.of(88, 0, 0, 0)])).rejects.toThrow("完整");
  await expect(read([Uint8Array.of(0, 0, 0, 255)])).rejects.toThrow("长度");
});
