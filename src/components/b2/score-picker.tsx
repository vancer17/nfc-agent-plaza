/** 列表与门店偏好共用星级标签。无评分只用于筛选，不写入自动起草星级。 */
import type { ReactElement } from "react";
import { Check } from "lucide-react";
import styles from "./score-picker.module.css";

export const RATINGS = [1, 2, 3, 4, 5];

interface ScorePickerProps {
  label: string;
  scores: number[];
  unscored?: boolean;
  disabled: boolean;
  onChange: (scores: number[], unscored: boolean) => void;
}

/** 保留原生复选框的键盘操作和读屏状态，整个标签均可点选。 */
export function ScorePicker({ label, scores, unscored, disabled, onChange }: ScorePickerProps): ReactElement {
  const options = unscored === undefined ? RATINGS : [...RATINGS, null];
  return <div className={styles.options} role="group" aria-label={label} data-unscored={unscored !== undefined}>
    {options.map(score => {
      const checked = score === null ? !!unscored : scores.includes(score);
      return <label key={score ?? "none"} className={styles.option}>
        <input type="checkbox" disabled={disabled} checked={checked} onChange={() => {
          if (score === null) onChange(scores, !unscored);
          else onChange(RATINGS.filter(value => value === score ? !checked : scores.includes(value)), !!unscored);
        }} />
        {score === null ? "无评分" : score + " 星"}
        {checked && <Check size={11} strokeWidth={3} aria-hidden="true" />}
      </label>;
    })}
  </div>;
}
