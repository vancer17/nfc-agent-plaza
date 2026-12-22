/** 单镜标定几何回归。覆盖原图法向、画幅裁剪、旧草稿定位和分析像素风险，测试不读取现场图像。 */
import { expect, it } from "vitest";
import type { Geometry, Point } from "@/domain/calibration";
import { forbiddenSide, forbiddenArea, polygonSide } from "./door-workflow";
import { inspectGeometry, lineSide } from "./door-geometry";
import { maskCoverage } from "./polygon-validation";

const line: Point[] = [[.25, .5], [.75, .5]];

/** 构造一份只含手绘门线的旧草稿，确认本地检查不会重写点序。 */
function draft(outside: Point[], inside: Point[], segment = line): Geometry {
  return { zones: [], exclude: [], position_regions: [], heat_exclude: [], door: { key: "main", line: segment, outside, inside } };
}

it("任意门线及其反向都按同一原图分割，压线点保持中性，遮罩只到真实画框",
  /** 横线、竖线、斜线、过角点均不能因端点交换改变真实的禁画侧。 */
  (): void => {
    for (const segment of [line, [[.5, .1], [.5, .9]], [[.1, .1], [.9, .9]], [[.1, .25], [.6, .9]]] satisfies Point[][]) {
      const points: Point[] = [[.65, .1], [.88, .15], [.72, .2]];
      const sign = polygonSide(segment, points);
      if (!sign) throw new Error("测试点应在同侧");
      const area = forbiddenArea(segment, sign);
      expect(area.length).toBeGreaterThanOrEqual(3);
      const reversed = forbiddenArea(segment.slice().reverse(), sign === 1 ? -1 : 1);
      expect(reversed).toHaveLength(area.length);
      for (const [index, [x, y]] of area.entries()) {
        expect(reversed[index][0]).toBeCloseTo(x, 12);
        expect(reversed[index][1]).toBeCloseTo(y, 12);
      }
      for (const p of area) {
        expect([0, sign]).toContain(lineSide(segment, p));
        expect(p.some(/** 每个交点均在画幅边缘。 */ (v): boolean => v === 0 || v === 1)).toBe(true);
      }
    }
  });

it("门线与确认区顺序任意，只有非压线点才驱动辅助，旧稿方向不能推断时保持自由绘制",
  /** 两侧冲突不靠面积或重心猜测，存在明确对侧时可逐点修正旧稿。 */
  (): void => {
    const upper: Point[] = [[.1, .1], [.5, .15], [.25, .4]];
    const mixed: Point[] = [...upper, [.4, .7]];
    expect(forbiddenSide(draft(upper, [], []).door!, "inside")).toBe(0);
    expect(forbiddenSide(draft([], []).door!, "inside")).toBe(0);
    expect(forbiddenSide(draft([line[0]], []).door!, "outside")).toBe(0);
    expect(forbiddenSide(draft([line[0], upper[0]], []).door!, "outside")).toBe(1);
    expect(forbiddenSide(draft(upper, []).door!, "inside")).toBe(-1);
    expect(forbiddenSide(draft(upper, upper).door!, "inside")).toBe(0);
    expect(forbiddenSide(draft(mixed, mixed).door!, "inside")).toBe(0);
    expect(forbiddenSide(draft(upper, mixed).door!, "inside")).toBe(-1);
    expect(polygonSide(line, upper.slice(0, 2))).toBe(0);
  });

it("旧草稿呈 L 形包围另一侧时准确标出跨越门线延长线的顶点和边",
  /** 限定错侧时依据合法的对侧，避免把面积较大的错误部分当作正确一侧。 */
  (): void => {
    const old = draft([[.8, .15], [.94, .15], [.95, .8], [.45, .8], [.8, .62]],
      [[.2, .1], [.6, .1], [.6, .4], [.2, .4]]);
    const original = JSON.stringify(old);
    const issues = inspectGeometry(old, 848, 480);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ layer: { kind: "outside" }, vertices: [0, 1], edges: [1, 4] });
    expect(issues[0].message).toContain("延长线");
    expect(JSON.stringify(old)).toBe(original);
  });

it("确认区可恰好接触直线，同侧的两个确认区不可代表两个方向",
  /** 使用旧手绘区检查侧别，不能因端点调换顺序而拒绝合法规则。 */
  (): void => {
    const outside: Point[] = [[.25, .25], [.75, .25], [.75, .5], [.25, .5]];
    const inside: Point[] = [[.25, .5], [.75, .5], [.75, .75], [.25, .75]];
    expect(inspectGeometry(draft(outside, inside), 848, 480)).toEqual([]);
    expect(inspectGeometry(draft(outside, inside, line.slice().reverse()), 848, 480)).toEqual([]);
    expect(inspectGeometry(draft(outside, outside), 848, 480)[0].message).toContain("同侧");
  });

it("绘制未完成、自交、重复和边界折返可定位到具体的多边形，按点序插入共线点合法",
  /** 不把第一个分区误报成后续图层的问题，不改变只标分区的行为。 */
  (): void => {
    const valid: Point[] = [[.2, .2], [.5, .2], [.8, .2], [.8, .8], [.2, .8]];
    const geometry: Geometry = {
      zones: [{ key: "ok", polygon: valid }, { key: "unfinished", polygon: valid.slice(0, 2) }],
      exclude: [[[0, 0], [1, 1], [1, 0], [0, 1]]],
      position_regions: [], heat_exclude: [[...valid, valid[0]], [[0, 0], [.8, 0], [.2, 0], [0, .8]]],
    };
    expect(inspectGeometry(geometry, 848, 480)).toMatchObject([
      { layer: { kind: "zones", index: 1 }, message: expect.stringContaining("3 至 64") },
      { layer: { kind: "heat_exclude", index: 0 }, vertices: [0, 5] },
      { layer: { kind: "heat_exclude", index: 1 }, vertices: [1], edges: [0, 1] },
      { layer: { kind: "exclude", index: 0 }, edges: [0, 2] },
    ]);
  });

it("窄带和遮挡仅为参考提示，热力排除不影响门线",
  /** 触及遮挡时由边缘整计划预检决定是否可提交。 */
  (): void => {
    const segment: Point[] = [[.1, .05], [.9, .05]];
    const geometry = draft([[.1, 0], [.9, 0], [.9, .02], [.1, .02]],
      [[.1, .08], [.9, .08], [.9, .25], [.1, .25]], segment);
    geometry.heat_exclude = [[[0, 0], [1, 0], [1, 1], [0, 1]]];
    expect(inspectGeometry(geometry, 848, 480)).toMatchObject([
      { layer: { kind: "outside" }, warning: true, message: expect.stringContaining("窄") },
    ]);
    geometry.exclude = [[[.4, .04], [.6, .04], [.6, .06], [.4, .06]]];
    expect(inspectGeometry(geometry, 848, 480)).toMatchObject([
      { layer: { kind: "line" }, warning: true, message: expect.stringContaining("部分被隐私遮挡") },
      { layer: { kind: "outside" }, warning: true },
    ]);
  });

it("隐私遮挡取并集，覆盖全部顶点但留下中间空隙的图形仍有可见像素",
  /** 既要识别由两个遮挡共同覆盖的有限线段和确认区，也要保留画面中间的窄通道。 */
  (): void => {
    const geometry = draft([[.25, .3], [.75, .3], [.75, .47], [.25, .47]],
      [[.25, .53], [.75, .53], [.75, .7], [.25, .7]]);
    geometry.exclude = [[[0, .49], [.49, .49], [.49, .9], [0, .9]], [[.5, .49], [1, .49], [1, .9], [.5, .9]]];
    expect(inspectGeometry(geometry, 848, 480)).toMatchObject([
      { layer: { kind: "line" }, warning: true, message: expect.stringContaining("部分被隐私遮挡") },
      { layer: { kind: "inside" }, warning: true, message: expect.stringContaining("部分被隐私遮挡") },
    ]);
    geometry.exclude[0] = [[0, .49], [.5, .49], [.5, .9], [0, .9]];
    expect(inspectGeometry(geometry, 848, 480)).toMatchObject([
      { layer: { kind: "line" }, warning: true, message: expect.stringContaining("完全被隐私遮挡") },
      { layer: { kind: "inside" }, warning: true, message: expect.stringContaining("完全被隐私遮挡") },
    ]);
  });

it("仅分区的草稿也能识别完整遮挡，部分被遮的分区不作整区遮挡提示",
  /** 统计区无需门线，预警与整计划预检都只提示没有可见脚点的分区。 */
  (): void => {
    const geometry: Geometry = {
      position_regions: [], heat_exclude: [], exclude: [[[0, 0], [1, 0], [1, .5], [0, .5]]],
      zones: [{ key: "partial", polygon: [[.25, .1], [.5, .5], [.25, .9]] },
        { key: "full", polygon: [[.25, .1], [.75, .1], [.75, .5]] }],
    };
    expect(inspectGeometry(geometry, 848, 480)).toMatchObject([
      { layer: { kind: "zones", index: 1 }, warning: true, message: expect.stringContaining("完全被隐私遮挡") },
    ]);
  });

it("画幅外的空线段与完全被遮挡区分，斜跨边界的遮挡按裁剪后栅格估算",
  /** 归一化末端有可能落在 544 × 320 可见栅格之外，斜边端点的一像素误差可能改变遮挡类别。 */
  (): void => {
    const coverage = maskCoverage([[[0, 0], [1, 0], [.5, 1], [0, 1]]]);
    expect(coverage([[543 / 544, 1], [1, 319 / 320]])).toBe("empty");
    expect(coverage([[.9, .2], [.8, .3]])).toBe("partial");
    expect(coverage([[0, 0], [0, 1]])).toBe("full");
    expect(coverage([[.8, .8], [.9, 1]])).toBe("none");
  });
