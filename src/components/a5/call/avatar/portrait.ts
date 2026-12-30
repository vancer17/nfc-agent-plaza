/**
 * 小禾的二维轻量画师。直接绘制到目标分辨率，使用三维场景的百分之一为坐标单位。
 */
import type { Painter, Pose } from "./frame";

type Ink = string | CanvasGradient;
type Stops = Array<[number, string]>;

/** 在独立画布上创建二维角色，适用于无 WebGL 或低功耗设备。 */
export function makeFlatHost(canvas: HTMLCanvasElement): Painter {
  const context = canvas.getContext("2d", { alpha: true });
  if (!context) throw new Error("当前浏览器无法绘制小禾");
  const c = context;
  /** 给渐变添加色标。 */
  function stops(g: CanvasGradient, colors: Stops): CanvasGradient {
    for (const [t, color] of colors) g.addColorStop(t, color);
    return g;
  }
  /** 线性渐变。 */
  const linear = (a: number, b: number, x: number, y: number, colors: Stops): CanvasGradient =>
    stops(c.createLinearGradient(a, b, x, y), colors);
  /** 径向渐变。 */
  const radial = (x: number, y: number, r: number, colors: Stops): CanvasGradient =>
    stops(c.createRadialGradient(x, y, 0, x, y, r), colors);
  /** 填充角色轮廓。 */
  function fill(path: Path2D, color: Ink): void {
    c.fillStyle = color;
    c.fill(path);
  }
  /** 用圆形笔尖描画线条。 */
  function line(p: Path2D, color: Ink, w: number): void {
    c.strokeStyle = color;
    c.lineWidth = w;
    c.lineCap = "round";
    c.stroke(p);
  }
  /** 绘制带旋转角度的椭圆。 */
  function oval(x: number, y: number, w: number, h: number, color: Ink, rot = 0): void {
    c.beginPath();
    c.ellipse(x, y, w, h, rot, 0, 2 * Math.PI);
    c.fillStyle = color;
    c.fill();
  }
  /** 绘制带柔边的腮红或阴影。 */
  function soft(x: number, y: number, w: number, h: number, color: string): void {
    c.save();
    c.translate(x, y);
    c.scale(w, h);
    oval(
      0,
      0,
      1,
      1,
      radial(0, 0, 1, [
        [0, color],
        [1, color.slice(0, 7) + "00"],
      ]),
    );
    c.restore();
  }
  const leaf = new Path2D(
    "M0 0 C4 -21 21 -59 45 -48 C57 -42 68 -28 55 -24 C34 -18 10 4 0 0Z",
  );
  const vein = new Path2D("M4 -3 Q19 -22 39 -29");
  const body = new Path2D(
    "M0 -93 C-67 -93 -101 -49 -105 7 C-111 74 -67 93 0 93 C67 93 111 74 105 7 C101 -49 67 -93 0 -93Z",
  );
  const smile = new Path2D("M-9.9 -2 C-8 6 8 6 9.9 -2");
  const eyeArc = new Path2D("M-8.7 2 Q0 -8 8.7 2");
  const band = new Path2D(
    "M-96 55 C-60 64 55 64 96 52 Q93 69 69 76 C43 83 -40 87 -67 78 Q-88 72 -96 55Z",
  );
  const bandStitch = new Path2D("M-95 55 C-60 64 55 64 95 52");
  /** 按头部姿态和摆动角度绘制嫩芽。 */
  function drawSprout(frame: Pose): void {
    c.save();
    c.translate(0, -90 + frame.tilt * 18);
    c.rotate(-frame.foliage);
    oval(0.3, -6, 2.9, 5, "#10916b", 0.1);
    for (const s of [-1, 1]) {
      const size = s === 1 ? 1.02 : 0.88;
      c.save();
      c.translate(s * 0.65, s === 1 ? -4 : -4.8);
      c.scale(s * size, size);
      c.rotate(s === 1 ? -frame.leafRight : frame.leafLeft);
      const shades: Stops =
        s === 1
          ? [
              [0, "#ecffbf"],
              [0.2, "#b1f898"],
              [0.63, "#64d782"],
              [1, "#16986f"],
            ]
          : [
              [0, "#95ffce"],
              [0.42, "#45dab2"],
              [0.78, "#16b58e"],
              [1, "#078478"],
            ];
      fill(leaf, linear(18, -48, 35, -6, shades));
      line(vein, "#05734b61", 1.4);
      c.translate(-1, -0.7);
      line(vein, "#e1ffd299", 0.9);
      c.restore();
    }
    c.restore();
  }
  /** 在脸部轮廓内绘制视线、眨眼和跟随声音的口型。 */
  function drawFace(frame: Pose): void {
    const { turn, tilt, eyelid, grin, aperture } = frame;
    c.save();
    c.translate(87.5 * Math.sin(turn), 87.5 * Math.sin(tilt));
    c.scale(Math.cos(turn), Math.cos(tilt));
    for (const s of [-1, 1]) {
      soft(s * 56, 12, 35, 20, "#ff89705d");
      soft(s * 56, 12, 23, 14, "#ff89798a");
      for (let j = 0; j < 2; j++)
        oval((54 + j * 5.4) * s, 11 + j, 1, 2.7, "#ffdab9bd", 0.38);
      soft(s * 38, -3, 22, 21, "#763f3124");
      c.save();
      c.translate(s * 38, -4.7 - s * 0.32);
      if (grin) line(eyeArc, "#352033", 3.3);
      else {
        c.scale(1, eyelid);
        oval(
          0,
          0,
          8.7,
          12.5,
          radial(-3, -8, 17, [
            [0, "#694756"],
            [0.57, "#39293f"],
            [1, "#251834"],
          ]),
        );
        oval(-2.7, -4.9, 2.5, 2.85, "#fff");
        oval(2.9, 4.5, 1, 1.1, "#ffffffb9");
      }
      c.restore();
    }
    c.translate(0, 10);
    if (aperture <= 0.045) line(smile, "#3c1e30", 3.8);
    else {
      c.scale(1.08 - 0.27 * aperture, 0.27 + aperture * 0.88);
      oval(
        0,
        6.4,
        9.8,
        9.5,
        linear(0, 0, 0, 16, [
          [0, "#341423"],
          [1, "#642635"],
        ]),
      );
      oval(0, 11.35, 6.97, 3.7, "#fc8c8e");
    }
    c.restore();
  }
  /** 随头部方向移动蓝围巾的结。 */
  function drawScarf(frame: Pose): void {
    c.save();
    c.translate(0, frame.tilt * 42);
    fill(
      band,
      linear(0, 57, 1, 84, [
        [0, "#7498ff"],
        [0.2, "#426ae9"],
        [0.67, "#2b50cf"],
        [1, "#1f41ad"],
      ]),
    );
    line(bandStitch, "#92acff9e", 1.4);
    c.translate(43 + frame.turn * 63, 65);
    oval(
      16,
      8.7,
      20,
      8.9,
      linear(7, -5, 18, 17, [
        [0, "#88beff"],
        [0.7, "#4071fd"],
        [1, "#2744c6"],
      ]),
      0.42,
    );
    oval(
      7,
      14,
      8.5,
      17,
      linear(-4, 7, 15, 22, [
        [0, "#7095ff"],
        [0.63, "#355fe8"],
        [1, "#203bbb"],
      ]),
      -0.36,
    );
    oval(
      0,
      0,
      13.3,
      11.1,
      radial(-3, -6, 19, [
        [0, "#95c3ff"],
        [0.74, "#4072fb"],
        [1, "#263daa"],
      ]),
    );
    oval(
      0,
      0,
      7.7,
      7.6,
      radial(-3, -4.5, 12, [
        [0, "#fff7bb"],
        [0.45, "#ffcf50"],
        [0.8, "#ffac2b"],
        [1, "#d47f1b"],
      ]),
    );
    c.restore();
  }
  /** 按当前帧的层叠关系绘制四肢、身体、表情与装饰。 */
  function paint(frame: Pose): void {
    const k = canvas.width / 348;
    c.setTransform(k, 0, 0, k, 0, 0);
    c.clearRect(0, 0, 348, 348);
    c.translate(174, 192.5 - 100 * frame.bob);
    c.rotate(-frame.roll);
    c.scale(1 - (frame.stretch - 1) * 0.38, frame.stretch);
    for (const s of [-1, 1]) {
      c.save();
      c.translate(
        s * 88.5 + frame.turn * 9 + (s === 1 ? frame.reach * 100 : 0),
        38.8 + frame.tilt * 12 - (s === 1 ? frame.reach * 65 : 0),
      );
      c.rotate(s === -1 ? -frame.left : -frame.right);
      c.scale(s, 1);
      oval(
        15.6,
        0,
        25,
        15.1,
        radial(28, -10, 28, [
          [0, "#fff"],
          [0.45, "#fff7eb"],
          [0.82, "#eddfd8"],
          [1, "#ccbcc5"],
        ]),
      );
      c.restore();
      oval(
        s * 37.5 + frame.turn * 4,
        86.7 + frame.tilt * 3,
        19,
        15.5,
        linear(0, 79, 4, 103, [
          [0, "#ffebd9"],
          [0.66, "#f6c18b"],
          [1, "#dca287"],
        ]),
        -s * 0.32,
      );
    }
    fill(
      body,
      radial(-28, -53, 152, [
        [0, "#ffffff"],
        [0.4, "#fffefb"],
        [0.62, "#fffaf1"],
        [0.82, "#fff6e8"],
        [0.93, "#ecddd9"],
        [1, "#ccc0c8"],
      ]),
    );
    c.save();
    c.clip(body);
    fill(
      body,
      linear(-88, -41, 108, -4, [
        [0, "#fff4fc96"],
        [0.35, "#ffffff00"],
        [0.89, "#fff4e93d"],
        [1, "#faedfead"],
      ]),
    );
    soft(1, -95, 36, 17, "#edc8ad50");
    drawFace(frame);
    c.restore();
    drawSprout(frame);
    drawScarf(frame);
  }
  return {
    kind: "2d",
    /** 保持正方形绘制区域。 */
    resize(n: number): void {
      canvas.width = canvas.height = n;
    },
    paint,
  };
}
