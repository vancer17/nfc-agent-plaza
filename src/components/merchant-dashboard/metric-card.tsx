/** 经营总览中的指标卡，展示所选门店范围内的真实数据。 */
import type { LucideIcon } from "lucide-react";
import styles from "./dashboard.module.css";

/** 指标卡只接收当前范围的名称和累计值，图标颜色由页面指定。 */
interface MetricCardProps {
  label: string;
  value: number;
  icon: LucideIcon;
  tone: "blue" | "green" | "amber" | "violet";
}

/** 经营总览并列展示指标名称和累计值。 */
export function MetricCard({ label, value, icon: Icon, tone }: MetricCardProps) {
  return <article className={styles.metric}>
    <div><span>{label}</span><span className="b-metric-icon" data-tone={tone}><Icon aria-hidden="true" size={16} /></span></div>
    <strong>{value}</strong>
  </article>;
}
