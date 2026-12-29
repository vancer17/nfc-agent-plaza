/** B1 单店对话的补录和自动整理授权。两者先附到待发送问题，写入结果从服务端受理与笔记状态读取。 */
"use client";

import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactElement, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import { diagnosisWindows, formatDiagnosisWindow, type B1Period } from "@/domain/b1/evidence";
import { noteQuoteSchema } from "@/domain/b1/operating-note";
import { supplementDefinition, supplementMetrics, supplementSchema, type Supplement } from "@/domain/b1/supplement";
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

/** 补录的两个半开时间窗固定到当前会话，与提交给统计服务的周期相同。 */
interface WindowProps {
  period: B1Period;
  asOf: string;
}

/** 表单及已受理的卡片共用同一组北京时间端点。 */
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

/** 编辑中的数值用字符串表示，提交时才将非空内容转成数字。 */
interface Row {
  id: number;
  metric: string;
  label: string;
  unit: string;
  previous: string;
  current: string;
}

/** 创建空行或恢复已编辑的补录指标，保留手填单位与零值。 */
function row(id: number, metric?: Supplement["metrics"][number]): Row {
  return {
    id, metric: metric ? "metric" in metric ? metric.metric : "custom" : "",
    label: metric && "label" in metric ? metric.label : "", unit: metric && "unit" in metric ? metric.unit : "",
    previous: String(metric?.previous ?? ""), current: String(metric?.current ?? ""),
  };
}

/** 一组本轮补录，保存到门店与否由店主明确指定。 */
interface SupplementProps extends WindowProps {
  value?: Supplement;
  onClose: () => void;
  onApply: (value: Supplement) => void;
}

/** 经营者自行选择指标和口径，在发送前用与服务端相同的规则核验。 */
export function SupplementEditor({ value, period, asOf, onClose, onApply }: SupplementProps): ReactElement {
  const [rows, setRows] = useState<Row[]>(
    /** 恢复当前草稿，首次打开只创建一个待选指标。 */
    (): Row[] => value ? value.metrics.map(
      /** 使用本地行号保留每个输入框的身份。 */
      (metric: Supplement["metrics"][number], index: number): Row => row(index, metric),
    ) : [row(0)],
  );
  const nextId = useRef(rows.length);
  const [error, setError] = useState("");
  /** 将某一行的指定字段合入草稿，不重置其他行。 */
  function change(index: number, updates: Partial<Row>): void {
    setRows(rows.with(index, { ...rows[index], ...updates }));
  }
  /** 在表单内校验，成功时只把结构化内容附到问题。 */
  function apply(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const result = supplementSchema.safeParse({
      scope: data.get("scope"), estimated: data.get("quality") === "estimated", saveToShop: data.has("saveToShop"),
      metrics: rows.map(
        /** 自定义项携带指标名和单位，目录项只携带业务编号。 */
        (item: Row): object => ({
          ...(item.metric === "custom" ? { label: item.label, unit: item.unit } : { metric: item.metric }),
          previous: item.previous ? Number(item.previous) : undefined,
          current: item.current ? Number(item.current) : undefined,
        }),
      ),
    });
    if (!result.success) {
      const issue = result.error.issues[0];
      setError(issue.code === "custom" ? issue.message : "请核对指标、单位与数值，每项至少填写一期。");
      return;
    }
    onApply(result.data);
  }
  return <Editor title="补录经营数据" onClose={onClose}>
    <form onSubmit={apply}>
      <p className={css.sub}>按北京时间核对两期。缺少的数值留空。</p>
      <Periods period={period} asOf={asOf}/>
      <label>统计范围<input name="scope" required maxLength={120} placeholder="例如全店、午市或线上渠道" defaultValue={value?.scope}/></label>
      {rows.map(
        /** 选择预设指标或补充自定义单位，两期使用相同口径。 */
        (item: Row, index: number): ReactElement => {
          const selected = Object.entries(supplementMetrics).find(
            /** 通过编号取得预设单位。 */
            ([id]: [string, readonly string[]]): boolean => id === item.metric,
          );
          return <fieldset className={css.row} key={item.id}>
            <legend>指标 {index + 1}</legend>
            <div className={css.line}>
              <select aria-label={"指标 " + (index + 1)} required value={item.metric} onChange={
                /** 切换指标时不继承其他单位下的数值。 */
                (e: ChangeEvent<HTMLSelectElement>): void => change(index, { ...row(item.id), metric: e.target.value })
              }>
                <option value="">请选择指标</option>
                {Object.entries(supplementMetrics).map(
                  /** 展示服务端接受的指标名及其固定单位。 */
                  ([id, [label, unit]]: [string, readonly string[]]): ReactElement =>
                    <option key={id} value={id}>{label}（{unit}）</option>,
                )}
                <option value="custom">自定义指标</option>
              </select>
              {rows.length > 1 && <button type="button" aria-label={"移除指标 " + (index + 1)} onClick={
                /** 移除本行，不影响其他指标的输入。 */
                (): void => setRows(rows.toSpliced(index, 1))
              }><X size={16}/></button>}
            </div>
            {item.metric === "custom" && <div className={css.line}>
              <label>指标名称<input required maxLength={100} value={item.label} onChange={
                /** 记录经营者自定义指标名。 */
                (e: ChangeEvent<HTMLInputElement>): void => change(index, { label: e.target.value })
              }/></label>
              <label>单位<input required maxLength={24} value={item.unit} onChange={
                /** 自定义项不推断单位。 */
                (e: ChangeEvent<HTMLInputElement>): void => change(index, { unit: e.target.value })
              }/></label>
            </div>}
            <div className={css.line}>{(["previous", "current"] as const).map(
              /** 每期独立选填，精度及允许的负值由指标规则校验。 */
              (side: "previous" | "current"): ReactElement => <label key={side}>{side === "previous" ? "上期" : "本期"}
                {(selected?.[1][1] || item.unit) && "（" + (selected?.[1][1] || item.unit) + "）"}
                <input type="number" step="any" inputMode="decimal" placeholder="选填" value={item[side]} onChange={
                  /** 保留编辑中的负号和小数输入。 */
                  (e: ChangeEvent<HTMLInputElement>): void => change(index, { [side]: e.target.value })
                }/>
              </label>,
            )}</div>
          </fieldset>;
        },
      )}
      <button type="button" className={css.add} onClick={
        /** 增加一项不同指标。 */
        (): void => setRows([...rows, row(nextId.current++)])
      }><Plus size={14}/>添加指标</button>
      <div className={css.line}>
        <label className={css.check}><input type="radio" name="quality" value="actual" defaultChecked={!value?.estimated}/>按记录填报</label>
        <label className={css.check}><input type="radio" name="quality" value="estimated" defaultChecked={value?.estimated}/>商家估算</label>
      </div>
      <label className={css.check}><input type="checkbox" name="saveToShop" defaultChecked={value?.saveToShop}/>发送时保存到本店</label>
      <p className={css.sub}>默认仅本轮使用。保存到本店会更新相同期间、范围和指标的已填数值。</p>
      {error && <p className={css.warning} role="alert">{error}</p>}
      <div className={css.actions}><button type="button" onClick={onClose}>取消</button>
        <button type="submit" className={css.primary}>附到本轮问题</button></div>
    </form>
  </Editor>;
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
