/** 星级跟随当前门店的偏好，时间与星级都在服务端分页前过滤。 */
import { ArrowLeft, ChevronRight } from "lucide-react";
import type { ReactElement } from "react";
import type { B2Filters } from "@/domain/b2/schema";
import { RATINGS, ScorePicker } from "./score-picker";
import styles from "./workspace.module.css";

interface FilterProps {
  filters: B2Filters;
  history: boolean;
  disabled: boolean;
  effectiveScores?: number[] | null;
  outsideReadyCount?: number;
  onChange: (filters: B2Filters) => void;
  onReturn: () => void;
}

/** 手动全选不传星级，清空显式提交空范围。仅启用投诉的门店仍可查看已有任务。 */
function selection(filters: B2Filters, effectiveScores?: number[] | null) {
  if (filters.scope === "auto" && effectiveScores !== null) {
    return { scores: effectiveScores ?? [], unscored: false };
  }
  const values = (filters.scores ?? filters.score)?.split(",");
  return {
    scores: values ? RATINGS.filter(score => values.includes(String(score))) : RATINGS,
    unscored: !values || values.includes("none"),
  };
}

/** 范围外待审核和刚导入的评价都是临时视图，返回时恢复进入前的筛选。 */
export function ReviewFilters({
  filters, history, disabled, effectiveScores, outsideReadyCount = 0, onChange, onReturn,
}: FilterProps): ReactElement {
  const special = filters.importId ? "本次导入" : filters.scope === "outside" ? "其他星级待审核" : undefined;
  const { scores, unscored } = selection(filters, effectiveScores);
  const all = scores.length === RATINGS.length && unscored;
  const { days, scope } = filters;
  const outsideLabel = `另有 ${outsideReadyCount} 条其他星级待审核`;

  function changeScores(next: number[], includeUnscored: boolean): void {
    const values = next.map(String);
    if (includeUnscored) values.push("none");
    onChange({ scores: values.length === RATINGS.length + 1 ? undefined : values.join(",") || "empty", days });
  }

  return <div className={styles.filters} role="group" aria-label="筛选评价">
    {special ? <>
      <button type="button" className={styles.textButton} disabled={disabled} onClick={onReturn}>
        <ArrowLeft size={15} aria-hidden="true" />返回列表
      </button>
      <strong>{special}</strong>
    </> : <>
      <ScorePicker label="评价星级" scores={scores} unscored={unscored} disabled={disabled} onChange={changeScores} />
      <button type="button" className={styles.textButton} disabled={disabled}
        onClick={() => changeScores(all ? [] : RATINGS, !all)}>{all ? "清空" : "全部"}</button>
      {!history && !scope && <button type="button" className={styles.textButton} disabled={disabled}
        onClick={() => onChange({ scope: "auto", days })}>恢复偏好</button>}
      {scope === "auto" && effectiveScores?.length === 0 && <span>仅已有任务</span>}
      {scope === "auto" && outsideReadyCount > 0 && <button type="button" className={styles.textButton}
        aria-label={outsideLabel} disabled={disabled} onClick={() => onChange({ scope: "outside", days })}>
        <span className={styles.fullCount}>{outsideLabel}</span>
        <span className={styles.shortCount}>其他星级 {outsideReadyCount} 条</span>
        <ChevronRight size={15} aria-hidden="true" />
      </button>}
      <select aria-label="评价时间" disabled={disabled} value={days ?? ""}
        onChange={event => onChange({ ...filters, days: (event.target.value || undefined) as B2Filters["days"] })}>
        <option value="">全部时间</option>
        <option value="1">近 24 小时</option>
        <option value="7">近 7 天</option>
        <option value="30">近 30 天</option>
      </select>
    </>}
  </div>;
}
