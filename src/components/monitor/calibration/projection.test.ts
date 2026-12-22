/** 单镜标定数学基准。用原始画幅、分析像素及浏览器 CSS 像素三套独立标尺校验。 */
import { expect, it } from "vitest";
import type { Point } from "@/domain/calibration";
import { fit, nudge, pick, project } from "./projection";

it("横竖屏、不同设备像素比、四向旋转和缩放后，回读顶点误差小于一个分析像素",
  /** 将模拟的设备坐标转换回 CSS 坐标，保留子像素精度。 */
  (): void => {
    for (const size of [[354, 252], [1024, 540], [608, 926], [736, 304]] satisfies Point[]) {
      for (const original of [[848, 480], [1920, 1080], [720, 1280]] satisfies Point[]) {
        for (const zoom of [1, 2, 4, 8]) {
          for (const turns of [0, 1, 2, 3]) {
            const matrix = fit(size, original, { zoom, turns, pan: [27, -49] });
            for (const point of [[0, 0], [1, 1], [.34, .6], [.76, .21]] satisfies Point[]) {
              const [x, y] = project(matrix, point);
              for (const density of [1, 1.25, 2, 3]) {
                const actual = pick(matrix, [x * density / density, y * density / density]);
                if (!actual || Math.abs(point[0] - actual[0]) * 544 > 1 || Math.abs(point[1] - actual[1]) * 320 > 1)
                  throw new Error("坐标往返超过一像素");
              }
            }
          }
        }
      }
    }
    const matrix = fit([1060, 720], [848, 480], { zoom: 1, turns: 0, pan: [0, 0] });
    expect(pick(matrix, [265, 210])).toEqual([.25, .25]);
    expect(pick(matrix, [265, 59.99])).toBeNull();
    expect(pick(matrix, [265, 661])).toBeNull();
    expect(pick(matrix, [NaN, 121])).toBeNull();
  });

it("纵向机位旋转后左右留边不可落点，键盘保持屏幕方向，移动步幅仍用分析像素",
  /** 校验真实的图像边界及区域拖动，不让视口比例修改原始坐标。 */
  (): void => {
    const rotated = fit([1000, 424], [848, 480], { zoom: 1, turns: 1, pan: [100, -200] });
    expect(pick(rotated, [379, 212])).toBeNull();
    expect(pick(rotated, [380, 0])).toEqual([0, 1]);
    expect(pick(rotated, [620, 424])).toEqual([1, 0]);
    expect(nudge(rotated, [.5, .5], 1, 0)).toEqual([.5, .5 - 1 / 320]);
    expect(nudge(rotated, [1, .5], 0, 10)).toEqual([1, .5]);
    expect(nudge(rotated, [.5, .5], 0, 1)).toEqual([.5 + 1 / 544, .5]);
  });
