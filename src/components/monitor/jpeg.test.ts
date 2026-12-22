/** 兼容媒体协议回归。同一消息中的遮挡画面、帧龄和可选观测必须整体通过校验。 */
import { describe, expect, it } from "vitest";
import { parseJpeg } from "./jpeg";

/** 构造仅用于检查协议边界的 JPEG 包。 */
function packet(fields: Record<string, unknown>): ArrayBuffer {
  const boxes = fields.boxes as number[][] | undefined;
  const observed = boxes && !("analysisVersion" in fields) && !("tracking" in fields) ? {
    analysisVersion: 2, tracking: { segment: "test:1", source: { num: "2", den: 5 },
      observations: boxes.map(/** 默认夹具携带完整逐框证据。 */ (box): { id: number; evidence: string } => ({ id: box[4], evidence: "strong" })) },
  } : {};
  const header = { ...observed, ok: true, cursor: "epoch.2", ageMs: 20, width: 848, height: 480, length: 4, ...fields };
  const bytes = new TextEncoder().encode(JSON.stringify(header) + "\n");
  return Uint8Array.from([...bytes, 255, 216, 255, 217]).buffer;
}

describe("兼容媒体订阅", /** 只接受本次分析权限内的完整图像和实测框。 */ () => {
  it("JPEG完整保留第二版弱观测，缺失版本或观测不可降级成旧版", (): void => {
    const tracking = { segment: "run:2", source: { num: "90001", den: 90000 },
      observations: [{ id: 82, evidence: "weak" }] };
    const fields = { boxes: [[0.1, 0.2, 0.3, 0.4, 82]], analysisVersion: 2, tracking };
    expect(parseJpeg(packet(fields), true).info.tracking).toEqual(tracking);
    for (const invalid of [{ ...fields, analysisVersion: 3 }, { ...fields, analysisVersion: undefined },
      { ...fields, tracking: undefined }, { ...fields, tracking: { ...tracking, observations: [] } }]) {
      expect(() => parseJpeg(packet(invalid), true)).toThrow();
    }
    expect(() => parseJpeg(packet(fields), false)).toThrow();
  });
  it("区分等待分析、实测空场和带框画面", /** 核对三种状态没有共用上一帧框。 */ () => {
    expect(parseJpeg(packet({}), true).info.boxes).toBeUndefined();
    expect(parseJpeg(packet({ boxes: [] }), true).info.boxes).toEqual([]);
    const boxes = [[0.1, 0.2, 0.3, 0.4, 82]];
    expect(parseJpeg(packet({ boxes }), true).info.boxes).toEqual(boxes);
    expect(/** 普通订阅拒收超范围观测。 */ () => parseJpeg(packet({ boxes }), false)).toThrow();
  });

  it("拒收超龄、重复编号、截断和混合负载", /** 验证非法帧无法继续交给解码器。 */ () => {
    const box = [0.1, 0.2, 0.3, 0.4, 82];
    for (const fields of [{ ageMs: 1001 }, { boxes: [box, box] }, { length: 5 }, { unexpected: true }]) {
      expect(/** 任一字段不满足协议都拒绝整帧。 */ () => parseJpeg(packet(fields), true)).toThrow();
    }
    expect(/** 末尾损坏的图像不应交付。 */ () => parseJpeg(packet({}).slice(0, -1), false)).toThrow();
  });
  it("拒绝已退役的旁路统计负载", /** 统一分析契约不接受另一套计数生产者。 */ (): void => {
    expect(() => parseJpeg(packet({ boxes: [], occupancy: { count: 1, zones: {}, entries: 0, exits: 0 } }), true)).toThrow();
  });
});
