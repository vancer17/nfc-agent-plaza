/** B1 浏览器订阅层。只向会话交付带完整 SSE 序号、通过业务契约校验的事件。 */
import { chatEventSchema, type ChatEvent } from "@/domain/b1/chat";

/** 阻止无边界的错误响应耗尽标签页内存。 */
const maxFrameChars = 1024 * 1024;
/** 服务每十秒发送心跳，连续静默时交给订阅端有限重连。 */
const silenceMs = 45_000;

/** 协议损坏无法靠丢弃单帧修复，保留已确认游标并交给经营者手动续读。 */
export class InvalidFrame extends Error {
  /** 使用商户可读的原因代替原始响应及解码错误。 */
  constructor() {
    super("这轮诊断的消息不完整，请重新连接查看结果。");
  }
}

/** 传输编号独立于持久化的业务内容。 */
interface Frame {
  sequence: number;
  event: ChatEvent;
}

/** 解析单个完整帧，忽略心跳，数据事件必须有唯一的正整数序号。 */
function parseFrame(frame: string): Frame | undefined {
  const data: string[] = [];
  let sequence: number | undefined;
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith("id:")) {
      const value = line.slice(3).trim();
      if (sequence !== undefined || !/^[1-9]\d*$/.test(value)) throw new InvalidFrame();
      sequence = Number(value);
      if (!Number.isSafeInteger(sequence)) throw new InvalidFrame();
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).trimStart());
    } else if (line && !line.startsWith(":")) {
      throw new InvalidFrame();
    }
  }
  if (sequence === undefined && !data.length) return;
  if (!sequence || !data.length) throw new InvalidFrame();
  try {
    return { sequence, event: chatEventSchema.parse(JSON.parse(data.join("\n"))) };
  } catch {
    throw new InvalidFrame();
  }
}

/** 逐块解码 UTF-8，保留跨分块的帧边界，断流时丢弃未完成的尾帧。 */
export async function* readDiagnosisEvents(response: Response): AsyncGenerator<Frame> {
  if (!response.body || !/^text\/event-stream(?:;|$)/i.test(response.headers.get("Content-Type") ?? "")) {
    await response.body?.cancel();
    throw new InvalidFrame();
  }
  const reader = response.body.pipeThrough(new TextDecoderStream("utf-8", { fatal: true })).getReader();
  let buffer = "";
  try {
    while (true) {
      const deadline = setTimeout(
        /** 静默超时等价于网络提前结束，已损坏的读取器由下方统一释放。 */
        (): void => { void reader.cancel().catch(
          /** 解码或网络失败已经交由正在等待的 read 处理。 */
          (): void => {},
        ); },
        silenceMs,
      );
      const chunk = await reader.read().finally(
        /** 每次读操作结束都回收对应的静默期限。 */
        (): void => clearTimeout(deadline),
      );
      if (chunk.done) return;
      buffer += chunk.value;
      let boundary = /\r?\n\r?\n/.exec(buffer);
      while (boundary) {
        if (boundary.index > maxFrameChars) throw new InvalidFrame();
        const frame = parseFrame(buffer.slice(0, boundary.index));
        buffer = buffer.slice(boundary.index + boundary[0].length);
        if (frame) yield frame;
        boundary = /\r?\n\r?\n/.exec(buffer);
      }
      if (buffer.length > maxFrameChars) throw new InvalidFrame();
    }
  } finally {
    try { await reader.cancel(); } catch { /* 原始读取异常由调用方处理。 */ }
    reader.releaseLock();
  }
}
