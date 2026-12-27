/** 只读客流详情。只显示人数卡片同一批观测，旧版访问时长不折算区域经营数据。 */
import { useId, useLayoutEffect, useRef } from "react";
import { Scan, X } from "lucide-react";
import { formatPersonMinutes, trafficMessage, trafficQuality } from "@/domain/traffic-display";
import type { PresentedTraffic } from "./analysis-feed";
import styles from "./traffic-details.module.css";

interface TrafficDetailsProps extends Partial<PresentedTraffic> {
  name: string;
  onClose: () => void;
}

function decimal(value: number): string {
  return value > 0 && value < .05 ? "<0.1" : String(Math.round(value * 10) / 10);
}

function percent(part: number, total: number): string {
  const ratio = Math.min(100, part / total * 100);
  return (ratio >= 99.95 && ratio < 100 ? ">99.9" : decimal(ratio)) + "%";
}

export function TrafficDetails({ name, rule, summary, recent, onClose }: TrafficDetailsProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const zones = new Map(summary?.zones.map(zone => [zone.key, zone]));
  const door = rule?.door && summary?.doorStatus;
  const showGate = rule?.door && door !== "unreliable" && door !== "empty";
  const accumulating = door === "collecting" || summary?.zones.some(({ occupancy }) =>
    occupancy && trafficQuality({ validSeconds: occupancy.validSeconds }) === "collecting");
  const notice = summary?.interrupted ? "今日部分时段缺少数据，仅统计有记录的时段。"
    : accumulating ? "今日数据积累中" : "";

  useLayoutEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    return () => panel.close();
  }, []);

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={title} aria-describedby={title + "-camera"}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <header>
      <h2 id={title}>客流详情</h2>
      <span id={title + "-camera"} title={name}>{name}</span>
      <button type="button" aria-label="关闭客流详情" onClick={onClose}><X size={18} aria-hidden /></button>
    </header>
    <div className={styles.body} tabIndex={0} role="region" aria-label="机位客流统计">
      {summary ? <>
        <dl className={styles.overview}>
          <div><dt>{recent ? "最近人数" : "当前人数"}</dt><dd>{summary.current} 人</dd></div>
          {showGate && <>
            <div><dt>今日进店</dt><dd>{summary.entries} 人次</dd></div>
            <div><dt>今日离店</dt><dd>{summary.exits} 人次</dd></div>
          </>}
        </dl>
        {door === "unreliable" && <p className={styles.partial}>{trafficMessage(door)}</p>}
        {door === "empty" && <p>今日暂无进出数据</p>}
        {door === "partial" && <p>今日进出仅统计方向已确认的人次。</p>}
        {!!rule?.zones.length && <h3 className={styles.period}>今日区域表现</h3>}
        {rule?.zones.map(zone => {
          const stats = zones.get(zone.key);
          const o = stats?.occupancy;
          const n = o?.current ?? stats?.current;
          const valid = o && o.validSeconds > 0;
          return <section key={zone.key} aria-label={zone.label}>
            <div className={styles.zoneHeader}>
              <h4><Scan size={15} aria-hidden />{zone.label}</h4>
              <span className={styles.current}>
                <span className={styles.srOnly}>{recent ? "最近人数" : "当前人数"}</span>
                {n === undefined ? "—" : n === 0 && o?.uncertain ? null : n + " 人"}
                {!!o?.uncertain && <span className={styles.uncertain}>{o.uncertain} 人待确认</span>}
              </span>
            </div>
            {o ? <dl className={styles.occupancy}>
              <div><dt>累计停留</dt><dd>{valid ? formatPersonMinutes(o.personSeconds / 60) : "—"}</dd></div>
              <div><dt>平均人数</dt><dd>{valid ? decimal(o.personSeconds / o.validSeconds) + " 人" : "—"}</dd></div>
              <div><dt>有人率</dt><dd>{valid ? percent(o.occupiedSeconds, o.validSeconds) : "—"}</dd></div>
            </dl> : <p>暂无区域统计</p>}
          </section>;
        })}
        {notice && <p className={summary.interrupted ? styles.partial : undefined}>{notice}</p>}
      </> : <p role="status">暂无客流数据</p>}
    </div>
  </dialog>;
}
