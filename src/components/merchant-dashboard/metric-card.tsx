/** 经营总览中的指标卡，展示所选门店范围内的真实数据。 */
import type { LucideIcon } from "lucide-react";
import styles from "./dashboard.module.css";

interface MetricCardProps {
  label: string;
  value: number;
  detail: string;
  icon: LucideIcon;
  tone: "blue" | "green" | "amber" | "violet";
}

/** 每项指标并列展示名称、累计值和统计口径。 */
export function MetricCard({ label, value, detail, icon: Icon, tone }: MetricCardProps) {
  return <article className={styles.metric}>
    <div><span>{label}</span><span className="b-metric-icon" data-tone={tone}><Icon aria-hidden="true" size={16} /></span></div>
    <strong>{value}</strong>
    <p>{detail}</p>
  </article>;
}
