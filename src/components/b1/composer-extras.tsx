/** B1 自动整理授权及历史经营补录回执。旧数据仅供回看。 */
"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactElement, type ReactNode } from "react";
import { X } from "lucide-react";
import { diagnosisWindows, formatDiagnosisWindow, type B1Period } from "@/domain/b1/evidence";
import { noteQuoteSchema } from "@/domain/b1/operating-note";
import { supplementDefinition, type Supplement } from "@/domain/b1/supplement";
import { CaptureSetting } from "./operating-note";
import { diagnosisEndpoint } from "./diagnosis-scope";
import css from "./write-card.module.css";

/** 独立于提问表单的编辑器，取消和 Esc 都不提交经营问题。 */
function Editor({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }): ReactElement {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(
    /** 由浏览器管理模态焦点，关闭后恢复到触发按钮。 */
    (): (() => void) => {
      const dialog = ref.current;
      dialog?.showModal();
      /** 切换草稿时释放当前模态框。 */
      return (): void => dialog?.close();
    }, [],
  );
  return <dialog ref={ref} className={css.editor} aria-label={title} onCancel={onClose}>
    <header><h3>{title}</h3><button type="button" aria-label="取消编辑" onClick={onClose}><X size={19}/></button></header>
    {children}
  </dialog>;
}

/** 已交付的补录回执沿用原会话的两期窗口。 */
interface WindowProps {
  period: B1Period;
  asOf: string;
}

/** 按当时的北京时间端点展示历史记录。 */
function Periods({ period, asOf }: WindowProps): ReactElement {
  const windows = diagnosisWindows(period, new Date(asOf));
  return <div className={css.periods}>
    <span>上期 · {formatDiagnosisWindow(windows.previous)}</span>
    <span>本期 · {formatDiagnosisWindow(windows.current)}</span>
  </div>;
}

/** 用户提交值与保存范围来自受理回执，未填的数值与真实的零分开标注。 */
export function SupplementCard({ supplement, period, asOf }: WindowProps & { supplement: Supplement }): ReactElement {
  return <section className={css.card} aria-label="本轮补录">
    <h4>经营补录 · {supplement.scope}</h4>
    <p className={css.sub}>{supplement.estimated ? "商家估算" : "按记录填报"} · {supplement.saveToShop ? "已保存到本店" : "仅本轮使用"}</p>
    <Periods period={period} asOf={asOf}/>
    <table><thead><tr><th>指标</th><th>上期</th><th>本期</th></tr></thead>
      <tbody>{supplement.metrics.map(
        /** 按指标定义展示单位，逐格保留回执中的数值。 */
        (metric: Supplement["metrics"][number]): ReactElement => {
          const [name, unit] = supplementDefinition(metric);
          return <tr key={name}><th>{name}（{unit}）</th><td>{metric.previous ?? "未填"}</td><td>{metric.current ?? "未填"}</td></tr>;
        },
      )}</tbody></table>
  </section>;
}

/** 仅为现有会话单独填写本轮同意长期保存的原话。 */
interface CaptureEditorProps {
  shopId: string;
  sessionId: string;
  value: string;
  replying: boolean;
  onClose: () => void;
  onChange: (value: string) => void;
}

/** 先核对会话开关，再由经营者逐字指定可整理的内容，永不默认选中整条问题。 */
export function CaptureEditor({ shopId, sessionId, value, replying, onClose, onChange }: CaptureEditorProps): ReactElement {
  const [error, setError] = useState("");
  /** 只收取经营者亲自填写且同意长期保存的文本。 */
  function apply(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const content = noteQuoteSchema.safeParse(new FormData(event.currentTarget).get("quote"));
    if (!content.success) {
      setError("请填写同意长期保存的本轮经营原话。");
      return;
    }
    onChange(content.data);
    onClose();
  }
  return <Editor title="授权自动整理" onClose={onClose}>
    <p className={css.sub}>打开会话开关后，仍需逐轮授权。只填写你同意长期保存在本店笔记的自有经营事实，请勿填写他人转述或仅供本轮使用的内容。</p>
    <CaptureSetting endpoint={diagnosisEndpoint(shopId)} sessionId={sessionId} onDisabled={
      /** 撤销整理后清除本轮尚未发出的原话。 */
      (): void => onChange("")
    }>
      <form onSubmit={apply}>
        <label>本轮授权原话<textarea name="quote" rows={4} required maxLength={noteQuoteSchema.maxLength ?? undefined} defaultValue={value}/></label>
        {error && <p className={css.warning} role="alert">{error}</p>}
        <p className={css.sub}>{replying ? "请逐字填写本轮手输答复中的一段原话。" : "发送时会将这段原话一并加入本轮问题。"}</p>
        <div className={css.actions}><button type="button" onClick={onClose}>取消</button>
          <button type="submit" className={css.primary}>同意长期保存这段原话</button></div>
      </form>
    </CaptureSetting>
  </Editor>;
}
