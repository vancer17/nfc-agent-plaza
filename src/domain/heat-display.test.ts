/**
 * 门店监控的热力显示回归。只用合成的单镜汇总网格，检查热区形态、掩码和公开输入契约。
 * 比较同一画面内的强弱关系，允许调整调色板和扩散半径。
 */
import { describe, expect, it, vi } from "vitest";
import { heatIntensity, paintHeat, rollingLimit } from "./heat-display";
import { heatMetric, heatPeriod, heatResponse, monitorVersion, type HeatResponse } from "./monitor";

const width = 34;
const height = 20;

/** 将合成场景的列、行换算为边缘网格的行优先下标。 */
function cell(x: number, y: number): number {
  return y * width + x;
}

/** 创建独立的一刻钟冷启动窗口，每个用例单独填写观测格和排除区。 */
function grid(): HeatResponse {
  return {
    status: "ok", width, height, start: 1_800_000_000, end: 1_800_000_900, coverage: 1,
    values: new Array<number>(width * height).fill(0), blocked: [], exclude: [], reference: null,
  };
}

describe("单镜热区形态", /** 使用相对关系验证平滑、遮挡、稀疏样本和参考基准。 */ () => {
  it("实时色阶平滑过渡，排除遮挡峰值且不跨越空场或缺测", /** 同一订阅内只平滑冷启动色阶。 */ (): void => {
    const data = grid();
    data.values[cell(10, 10)] = 50;
    data.values[cell(20, 10)] = 9999;
    data.blocked.push(cell(20, 10));
    const first = rollingLimit(data, "dwell");
    expect(first).toBe(50);
    data.values[cell(10, 10)] = 10;
    const next = rollingLimit(data, "dwell", first);
    expect(next).toBeGreaterThan(10);
    expect(next).toBeLessThan(50);
    for (const status of ["missing", "insufficient", "empty", "disabled"] as const)
      expect(rollingLimit({ ...data, values: [], status }, "dwell", next)).toBeUndefined();
    expect(rollingLimit({ ...data, reference: 100 }, "dwell", next)).toBeUndefined();
  });

  it("间隔落点在走廊内连接，经过范围比停留更窄", /** 检查横向连续性和垂直方向的衰减。 */ () => {
    const data = grid();
    for (let x = 4; x <= 28; x += 2) data.values[cell(x, 10)] = 40;
    const dwell = heatIntensity(data, "dwell", "auto");
    const passages = heatIntensity(data, "passages", "auto");
    for (let x = 5; x < 28; x++) {
      for (const field of [dwell, passages]) {
        expect(field[cell(x, 10)]).toBeGreaterThan(field[cell(x, 8)]);
      }
    }
    expect(passages[cell(16, 8)]).toBeLessThan(dwell[cell(16, 8)]);
  });

  it("隔桌两侧形成双峰，桌面排除后无残余热度", /** 区分无样本的低谷和明确不可通行的区域。 */ () => {
    const data = grid();
    for (let y = 8; y <= 12; y++) {
      data.values[cell(13, y)] = 40;
      data.values[cell(19, y)] = 40;
    }
    const field = heatIntensity(data, "dwell", "auto");
    expect(field[cell(16, 10)]).toBeLessThan(Math.min(field[cell(13, 10)], field[cell(19, 10)]));
    for (let y = 8; y <= 12; y++) {
      for (let x = 14; x <= 18; x++) data.blocked.push(cell(x, y));
    }
    const masked = heatIntensity(data, "dwell", "wide");
    for (const index of data.blocked) expect(masked[index]).toBe(0);
    expect(Math.min(masked[cell(13, 10)], masked[cell(19, 10)])).toBeGreaterThan(0);
  });

  it("各尺度都不穿越隔墙，也不改写原始汇总", /** 在禁区故意注入大值，验证无法影响邻格。 */ () => {
    const data = grid();
    for (let y = 0; y < height; y++) data.blocked.push(cell(16, y));
    data.values[cell(15, 10)] = 50;
    const clean = structuredClone(data);
    data.values[cell(16, 10)] = 1_000_000;
    const before = structuredClone(data);
    for (const range of ["fine", "auto", "wide"] as const) {
      const field = heatIntensity(data, "dwell", range);
      expect(field).toEqual(heatIntensity(clean, "dwell", range));
      expect(field[cell(15, 10)]).toBeGreaterThan(0);
      for (let i = 0; i < field.length; i++) {
        if (i % width >= 16) expect(field[i]).toBe(0);
      }
    }
    expect(data).toEqual(before);
  });

  it("画布放大后遮挡格边缘仍然透明", /** 截取实际像素缓冲区，检查双线性取样不向禁区漏色。 */ () => {
    const data = grid();
    const x = 16, y = 10, scale = 4;
    data.values[cell(x - 1, y)] = 60;
    data.blocked.push(cell(x, y));
    const canvas = document.createElement("canvas");
    canvas.width = width * scale;
    canvas.height = height * scale;
    const pixels = { data: new Uint8ClampedArray(canvas.width * canvas.height * 4) };
    const ctx = {
      createImageData: vi.fn().mockReturnValue(pixels),
      putImageData: vi.fn(), save: vi.fn(), restore: vi.fn(),
    };
    Object.defineProperty(canvas, "getContext", { value: vi.fn().mockReturnValue(ctx) });
    paintHeat(canvas, data, "dwell", "wide");
    expect(ctx.putImageData).toHaveBeenCalledWith(pixels, 0, 0);
    for (let row = y * scale; row < (y + 1) * scale; row++) {
      const boundary = (row * canvas.width + x * scale) * 4;
      expect(pixels.data[boundary - 1]).toBeGreaterThan(0);
      expect(pixels.data.slice(boundary, boundary + scale * 4)).toEqual(new Uint8ClampedArray(scale * 4));
    }
  });

  it("低频孤点不会自动变成高热区", /** 以同一位置的高信号作对照，宽尺度能扩散但不制造远端热点。 */ () => {
    const data = grid();
    const center = cell(15, 10);
    data.values[center] = 1;
    data.values[cell(4, 3)] = 4;
    const low = heatIntensity(data, "dwell", "auto");
    data.values[center] = 80;
    const high = heatIntensity(data, "dwell", "auto");
    expect(low[center]).toBeGreaterThan(0);
    expect(low[center]).toBeLessThan(high[center]);
    const fine = heatIntensity(data, "dwell", "fine");
    const wide = heatIntensity(data, "dwell", "wide");
    expect(wide[center + 2]).toBeGreaterThan(fine[center + 2]);
    expect(wide[cell(30, 10)]).toBe(0);
  });

  it("历史参考优先，冷启动忽略单格极值", /** 比较同一走道在不同强度基准下的结果。 */ () => {
    const data = grid();
    data.values.fill(40, cell(0, 8), cell(0, 12));
    const center = cell(16, 10);
    const cold = heatIntensity(data, "dwell", "auto");
    data.values[cell(0, 8)] = 10_000;
    expect(heatIntensity(data, "dwell", "auto")[center]).toBeCloseTo(cold[center]);
    const historical = heatIntensity({ ...data, reference: 400 }, "dwell", "auto");
    expect(historical[center]).toBeGreaterThan(0);
    expect(historical[center]).toBeLessThan(cold[center]);
    expect(Math.max(...historical)).toBeLessThanOrEqual(1);
  });
});

describe("监控热度输入", /** 校验浏览器与监控桥共享的指标、版本和汇总矩阵。 */ () => {
  it("只接受已知指标、固定统计窗口和带指纹的修订号", /** 拒绝不支持的请求参数。 */ () => {
    expect(heatMetric.safeParse("passages").success).toBe(true);
    expect(heatMetric.safeParse("tracks").success).toBe(false);
    expect(heatPeriod.safeParse("5m").success).toBe(true);
    expect(heatPeriod.safeParse("today").success).toBe(false);
    expect(heatPeriod.safeParse("10s").success).toBe(false);
    expect(monitorVersion.safeParse("p1.2.0123456789abcdef").success).toBe(true);
    expect(monitorVersion.safeParse("p1.2").success).toBe(false);
  });

  it("非正常窗口不带矩阵且不生成热点", /** 空场、缺测、样本不足和关闭状态均独立保留。 */ () => {
    const data = grid();
    data.values[cell(10, 10)] = 40;
    for (const status of ["missing", "empty", "insufficient", "disabled"] as const) {
      const response = heatResponse.parse({ ...data, status, values: [] });
      expect(response.status).toBe(status);
      expect(heatIntensity(response, "dwell", "auto")).toEqual(new Float32Array(width * height));
      expect(heatResponse.safeParse({ ...data, status }).success).toBe(false);
    }
  });

  it("拒绝越界、缺列、非法数值或夹带轨迹的汇总", /** 从完整窗口分别破坏单项输入约束。 */ () => {
    const data = grid();
    data.values[cell(10, 10)] = 40;
    data.blocked.push(0, width * height - 1);
    data.exclude.push([[0, 0], [0, 0.1], [0.1, 0]]);
    expect(heatResponse.parse(data)).toEqual(data);
    for (const invalid of [
      { width: height, height: width }, { values: data.values.slice(1) }, { values: [...data.values, 1] },
      { values: [NaN, ...data.values.slice(1)] }, { values: [-1, ...data.values.slice(1)] },
      { start: data.end + 1 }, { coverage: 1.1 }, { reference: 0 }, { blocked: [width * height] },
      { blocked: [1.5] }, { exclude: [[[0, 0], [0, 1], [2, 0]]] }, { tracks: [] },
    ]) {
      expect(heatResponse.safeParse({ ...data, ...invalid }).success, Object.keys(invalid).join(", ")).toBe(false);
    }
  });
});

it("拒绝已退出主线的采样热度口径", /** 单位与网格不符时不能展示成正式热度。 */ (): void => {
  expect(heatMetric.safeParse("samples").success).toBe(false);
  expect(heatResponse.safeParse({ ...grid(), width: 48, height: 27, frames: 1300, ttlMs: 5800 }).success).toBe(false);
});
