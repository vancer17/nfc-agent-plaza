/**
 * 三维和轻量版共用的角色动作。绘制层不处理门店信息或顾客语音。
 */

/** 已计算好的当前帧姿态，角度均为弧度。 */
export interface Pose {
  t: number;
  m: number;
  turn: number;
  tilt: number;
  roll: number;
  bob: number;
  stretch: number;
  aperture: number;
  eyelid: number;
  grin: boolean;
  left: number;
  right: number;
  foliage: number;
  leafLeft: number;
  leafRight: number;
  reach: number;
}

/** 画布尺寸与绘制生命周期由通话页面管理。 */
export interface Painter {
  kind: "3d" | "2d";
  resize: (size: number) => void;
  paint: (frame: Pose) => void;
  dispose?: () => void;
}
