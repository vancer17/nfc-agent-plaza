/** 门店级自动起草、回复语气与示例设置。版本随本次打开的偏好固定，保存时检测并发修改。 */
"use client";

import { useState, type ReactElement } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import type { B2Preferences } from "@/domain/b2/schema";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import { b2Request } from "./api";
import { RATINGS, ScorePicker } from "./score-picker";
import styles from "./workspace.module.css";

/** 保存成功时由工作区刷新当前门店，取消只放弃本次编辑。 */
interface PreferencesProps {
  shopId: string;
  shopName: string;
  preferences: B2Preferences;
  onClose: () => void;
  onSaved: (value: B2Preferences) => void;
}

/** 抽屉按需挂载，提交字段与后台保存的其他历史偏好隔离。 */
export function PreferencesDialog({ shopId, shopName, preferences, onClose, onSaved }: PreferencesProps): ReactElement {
  const [base] = useState(preferences);
  const [autoDraft, setAutoDraft] = useState(base.autoDraft ?? true);
  const [scores, setScores] = useState(base.autoScores ?? [1, 2]);
  const [complaints, setComplaints] = useState(base.autoComplaints ?? false);
  const [voice, setVoice] = useState(base.voice);
  const [examples, setExamples] = useState(base.examples);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dirty = autoDraft !== (base.autoDraft ?? true) || scores.join() !== (base.autoScores ?? [1, 2]).join()
    || complaints !== (base.autoComplaints ?? false) || voice !== base.voice || JSON.stringify(examples) !== JSON.stringify(base.examples);

  /** 排序决定模型能使用的前四条样例，保留文本中的换行和分隔符。 */
  function move(index: number, step: -1 | 1): void {
    const next = [...examples];
    const target = index + step;
    [next[index], next[target]] = [next[target], next[index]];
    setExamples(next);
  }

  /** 校验自动起草范围与样例长度，空白样例不入库。 */
  async function submit(): Promise<void> {
    if (busy) return;
    if (autoDraft && !scores.length && !complaints) {
      setError("请至少选择一项自动起草范围，或关闭自动起草。");
      return;
    }
    const samples = examples.map(/** 去除样例两端的空行。 */ (value): string => value.trim()).filter(Boolean);
    if (samples.length > 8 || samples.some(/** 逐条校验长度。 */ (value): boolean => value.length > 1500)) {
      setError("最多保存 8 条回复样例，每条不超过 1500 字。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const body = await b2Request<{ preferences: B2Preferences }>("/api/b2/preferences", {
        method: "PUT", body: JSON.stringify({
          voice, autoDraft, autoScores: scores, autoComplaints: complaints, examples: samples, shopId, version: base.version,
        }),
      });
      onSaved(body.preferences);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "保存失败，请稍后重试。");
    } finally {
      setBusy(false);
    }
  }

  return <EditorDrawer title="门店回复偏好" closeLabel="关闭回复偏好" dirty={dirty} locked={busy} error={error}
    onDismiss={onClose} onApply={/** 在抽屉内保留校验状态。 */ (): void => { void submit(); }}
    applyLabel={busy ? "正在保存…" : "保存回复偏好"}>
    <div className={styles.preference}>
      <small>{shopName}</small>
      <label><input type="checkbox" checked={autoDraft} disabled={busy}
        onChange={/** 只切换此门店的自动起草。 */ (event): void => setAutoDraft(event.target.checked)} />自动起草回复</label>
      {autoDraft && <>
        <div className={styles.scoreHead}>
          <span>自动起草星级</span>
          <button type="button" className={styles.textButton} disabled={busy}
            onClick={() => setScores(scores.length === RATINGS.length ? [] : RATINGS)}>
            {scores.length === RATINGS.length ? "清空星级" : "全部星级"}
          </button>
        </div>
        <ScorePicker label="自动起草星级" scores={scores} disabled={busy} onChange={setScores} />
        {scores.length < RATINGS.length && <label><input type="checkbox" disabled={busy} checked={complaints}
          onChange={event => setComplaints(event.target.checked)} />其他星级中提到投诉或改进建议的反馈</label>
        }
      </>}
      <small>仅处理新收到的店内反馈。历史和导入评价可手动起草，回复不会自动发送。</small>
    </div>
    <label className={styles.field}><span>回复语气</span>
      <textarea value={voice} onChange={/** 修改回复语气。 */ (event): void => setVoice(event.target.value)}
        rows={3} maxLength={1200} placeholder="例如，像店主正常说话，简洁直接。" disabled={busy} />
    </label>
    <section aria-label="商家历史回复样例" className={styles.samples}>
      <div className={styles.scoreHead}>
        <strong>回复样例</strong>
        <button type="button" className={styles.textButton} disabled={busy || examples.length >= 8}
          onClick={/** 末尾添加一条独立样例。 */ (): void => setExamples([...examples, ""])}><Plus size={15} aria-hidden />添加样例</button>
      </div>
      <small>前 4 条生效，最多保存 8 条。请去掉顾客的个人信息。</small>
      {examples.map(/** 每条样例可独立调整顺序和内容。 */ (value, index): ReactElement =>
        <div className={styles.field} key={index}>
          <div className={styles.sampleHead}>
            <span>样例 {index + 1} · {index < 4 ? "生效" : "备用"}</span>
            <button type="button" disabled={busy || index === 0} aria-label={"上移样例 " + (index + 1)}
              onClick={/** 前移一位。 */ (): void => move(index, -1)}><ArrowUp size={15} aria-hidden /></button>
            <button type="button" disabled={busy || index === examples.length - 1} aria-label={"下移样例 " + (index + 1)}
              onClick={/** 后移一位。 */ (): void => move(index, 1)}><ArrowDown size={15} aria-hidden /></button>
            <button type="button" disabled={busy} aria-label={"删除样例 " + (index + 1)}
              onClick={/** 未提交时允许直接移除。 */ (): void =>
                setExamples(examples.filter(/** 只删除所选位置。 */ (_, position): boolean => position !== index))}>
              <Trash2 size={15} aria-hidden />
            </button>
          </div>
          <textarea aria-label={"回复样例 " + (index + 1)} value={value}
            onChange={/** 只替换当前输入。 */ (event): void => {
              const next = [...examples];
              next[index] = event.target.value;
              setExamples(next);
            }} rows={3} maxLength={1500} placeholder="粘贴你认可的回复" disabled={busy} />
        </div>)}
    </section>
  </EditorDrawer>;
}
