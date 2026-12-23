/**
 * 门店监控同帧调试。只渲染父层解码核对过的单帧和当前规则，
 * 画面、轨迹、计数与可见停留均取自同一响应，不在浏览器内推算时长。
 */
"use client";

import { Clock3, Info, Pentagon } from "lucide-react";
import type { AnalysisFrame } from "@/domain/monitor-analysis";
import type { MonitorRule } from "@/domain/monitor-rules";
import { RuleOverlay, zoneColor } from "./rule-editor";
import styles from "./analysis-view.module.css";

/** 规则与分析帧使用同一原始画幅，JPEG 只作为等比例显示底图。 */
interface AnalysisProps {
  rule: MonitorRule;
  frame: AnalysisFrame;
}

/** 以当前设备的本地时间标注源帧，保留毫秒以区分同一秒内的多帧。 */
const frameClock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23",
});

/** 使用采集时刻，便于在空画面中核对视频是否在更新。 */
export function FrameTime({ at }: { at: number }) {
  return <time dateTime={new Date(at).toISOString()}>采集于 {frameClock.format(at)}</time>;
}

/** 对齐归一化检测框与历史轨迹。脚点直接取分析端用于区域判定的坐标。 */
function Track({ track, width, height }: Pick<AnalysisFrame, "width" | "height"> & { track: AnalysisFrame["tracks"][number] }) {
  const [left, top, right, bottom] = track.box;
  const x = left * width, y = top * height;
  const unit = Math.min(width / 560, height / 315);
  const tagWidth = 20 + String(track.id).length * 9;
  // 靠近边缘时为窄屏放大的编号预留位置。
  const tagX = Math.min(x, width - tagWidth * unit * 1.5);
  const tagY = y >= 28 * unit ? -18 : 0;
  const trail = track.trail.map(
    /** 把各历史脚点投影到当前帧的原始像素平面。 */
    ([px, py]) => `${px * width},${py * height}`,
  ).join(" ");

  return <g aria-label={`轨迹 ${track.id}`} className={styles.track}>
    <rect x={x} y={y} width={(right - left) * width} height={(bottom - top) * height}
      fill="none" stroke="currentColor" strokeWidth={1.7} vectorEffect="non-scaling-stroke" />
    {track.trail.length > 1 && <polyline points={trail} stroke="white" fill="none" strokeLinecap="round"
      strokeLinejoin="round" strokeWidth={2} vectorEffect="non-scaling-stroke" />}
    <circle cx={track.x * width} cy={track.y * height} r={4 * unit}
      fill="currentColor" stroke="#162c34" strokeWidth={1.3} vectorEffect="non-scaling-stroke" />
    <g transform={`translate(${tagX} ${y}) scale(${unit})`}>
      <g className={styles.tag}>
        <rect y={tagY} width={tagWidth} height={18} rx={3} fill="#132d28" />
        <text x={tagWidth / 2} y={tagY + 9} textAnchor="middle" dominantBaseline="central"
          fontSize={13} fontWeight={700} fill="currentColor">#{track.id}</text>
      </g>
    </g>
  </g>;
}

/** 按区域标识映射名称和色标。重叠区分别展示同一轨迹的多次停留。 */
function Statistics({ rule, frame }: AnalysisProps) {
  const { stats } = frame;
  const zones = new Map(rule.zones.map(
    /** 使用标定时的顺序着色，不能依赖分析响应的数组顺序。 */
    (zone, index) => [zone.id, { name: zone.name, color: zoneColor(index) }] as const,
  ));
  const stays = stats?.people.flatMap(
    /** 不在任何区域的轨迹只进入在画人数，不虚构停留。 */
    person => Object.entries(person.dwell).map(
      /** 秒数为零也表示已进入该区域。 */
      ([id, seconds]) => ({ track: person.id, id, seconds }),
    ),
  ) ?? [];

  return <aside className={styles.stats} aria-label="同帧统计">
    <dl className={styles.counts}>
      <div><dt>在画人数</dt><dd>{frame.tracks.length}</dd></div>
      <div><dt>累计进店</dt><dd>{rule.line && stats ? stats.entered : "—"}</dd></div>
      <div><dt>累计出店</dt><dd>{rule.line && stats ? stats.exited : "—"}</dd></div>
    </dl>
    {!stats ? <p>本帧暂无统计结果。</p> : <>
      {!rule.line && <p>未设置门线，暂不统计进出。</p>}
      {zones.size ? <>
        <h3><Pentagon size={15} />区域统计</h3>
        <div className={styles.scroll}>
          <table aria-label="区域统计">
            <thead><tr><th>区域</th><th>当前</th><th>到访</th><th>平均停留</th></tr></thead>
            <tbody>{stats.zones.map(
              /** 未完成任何一次停留时不显示虚假的零秒平均值。 */
              zone => <tr key={zone.id}>
                <th scope="row"><i style={{ background: zones.get(zone.id)?.color }} />{zones.get(zone.id)?.name ?? zone.id}</th>
                <td>{zone.current}</td>
                <td>{zone.visits}</td>
                <td>{zone.averageSeconds === null ? "—" : `${zone.averageSeconds.toFixed(1)} 秒`}
                  <small>完整 {zone.completed} 次</small>
                </td>
              </tr>,
            )}</tbody>
          </table>
        </div>
        <h3><Clock3 size={15} />区内停留</h3>
        {stays.length ? <div className={styles.scroll}>
          <table aria-label="区内停留" className={styles.stays}>
            <thead><tr><th>编号</th><th>所在区域</th><th>可见时长</th></tr></thead>
            <tbody>{stays.map(
              /** 区域与轨迹共同标识一个仍在进行的停留。 */
              stay => <tr key={`${stay.track}-${stay.id}`}>
                <th scope="row">#{stay.track}</th>
                <td>{zones.get(stay.id)?.name ?? stay.id}</td>
                <td>{stay.seconds.toFixed(1)} 秒</td>
              </tr>,
            )}</tbody>
          </table>
        </div> : <p>当前区域内无人。</p>}
        <p className={styles.note}><Info size={14} />平均停留只计完整进出。首次出现已在区内、跟踪中断等截断样本不计入均值。</p>
      </> : <p>未设置统计区域。</p>}
    </>}
  </aside>;
}

/** 视频墙和标定共用一套坐标变换。检测画面使用推理时的 JPEG，不能把旧框套到另一个时刻的直播上。 */
export function AnalysisCanvas({ frame, rule, label, className }: {
  frame: AnalysisFrame; rule?: MonitorRule; label: string; className: string;
}) {
  const { width, height } = frame;
  return <svg role="img" aria-label={label} viewBox={`0 0 ${width} ${height}`}
    style={rule ? { maxWidth: `${60 * width / height}dvh` } : undefined} className={className}>
    <image width={width} height={height} href={`data:image/jpeg;base64,${frame.image}`} preserveAspectRatio="none" />
    {rule && <RuleOverlay rule={rule} />}
    {frame.tracks.map(track => <Track key={track.id} width={width} height={height} track={track} />)}
  </svg>;
}

/** 一次渲染同一帧的图像、几何规则、轨迹与统计，宽屏并排、窄屏优先画面。 */
export function AnalysisView({ rule, frame }: AnalysisProps) {
  return <section className={styles.view} aria-label="同帧调试">
    <div className={styles.layout}>
      <figure>
        <AnalysisCanvas frame={frame} rule={rule} label="行人检测与轨迹" className={styles.canvas} />
        <figcaption>
          <span><i className={styles.box} />行人框</span>
          <span><i className={styles.trail} />轨迹</span>
          <span><i className={styles.foot} />脚点</span>
          <FrameTime at={frame.at} />
        </figcaption>
      </figure>
      <Statistics rule={rule} frame={frame} />
    </div>
  </section>;
}
