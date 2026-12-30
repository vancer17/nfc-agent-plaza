/**
 * 小禾自然视线。用相同的时间间隔积分前后两级滤波，低帧率下也能渐进回正。
 */
const HOLD_MS = 180;
const TRACK_RATE = 27;
const RETURN_RATE = 8;

/** 维护通话区域内的视线目标和头部姿态；离开时保留短暂停顿。 */
export function createGaze() {
  const target = [0, 0, 0]; // 横向、纵向、注意程度
  const lead = [0, 0, 0];
  const pose = [0, 0, 0];
  let returnAt = 0;

  /** 按头像半径归一化，相距较远时只限制幅度，保留方向。 */
  function follow(x: number, y: number): void {
    const d = Math.hypot(x, y);
    const scale = d ? (1.16 * Math.tanh(d / 1.1)) / d : 1;
    target[0] = x * scale;
    target[1] = y * scale;
    target[2] = 1;
    returnAt = Infinity;
  }

  /** 离开事件可以重复发生，首次计时后不再延长。 */
  function release(now: number): void {
    if (returnAt === Infinity) returnAt = now + HOLD_MS;
  }

  /** 计算本帧姿态，避免后台恢复时的超长时间差造成跳变。 */
  function step(now: number, elapsed: number): readonly number[] {
    const tracking = now < returnAt;
    const rate = tracking ? TRACK_RATE : RETURN_RATE;
    const u = (rate * Math.min(64, Math.max(0, elapsed))) / 1000;
    const decay = Math.exp(-u);
    for (let i = 0; i < pose.length; i++) {
      const goal = tracking ? target[i] : 0;
      const delta = lead[i] - goal;
      pose[i] = goal + (pose[i] - goal + u * delta) * decay;
      lead[i] = goal + delta * decay;
    }
    return pose;
  }

  /** 通话隐藏时清空残留方向。 */
  function reset(): void {
    pose.fill(0);
    lead.fill(0);
    returnAt = 0;
  }
  return { follow, release, step, reset };
}
