/**
 * 门店应用的偏好问题和评价平台设置。
 * 每次打开抽屉时从整店草稿读取，验证通过后才将本次修改应用到草稿。
 */
"use client";

import { useEffect, useRef, useState, type ReactElement, type RefObject } from "react";
import { Plus } from "lucide-react";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import { REVIEW_PLATFORM_PRESETS, type ReviewPlatformPreset } from "@/config/review-platforms";
import type { Merchant, ReviewTarget } from "@/domain/a1/schema";
import { memberPreferenceSchema, reviewTargetIssue, SHOP_ENTRY_LIMITS, type MemberPreference } from "@/domain/shops";
import { createAnonymousId } from "@/lib/anonymous-id";
import { ReviewBindings, supportsBinding } from "./review-bindings";
import styles from "./stores.module.css";
import layout from "./entry-editor.module.css";

/** 整店草稿中的应用设置与抽屉的提交边界，恢复未完成的旧草稿时允许直接定位错误。 */
interface SettingsProps<T> {
  initial: T;
  validateOnOpen: boolean;
  onApply: (value: T) => void;
  onDismiss: () => void;
}

/** 文本错误绑定到抽屉内的命名字段，兼容动态添加和移除选项。 */
interface FieldIssue { field: string; message: string }

/** 抽屉表单定位错误和新增字段所需的状态。 */
interface SettingsFields {
  fields: RefObject<HTMLDivElement | null>;
  issue: FieldIssue | null;
  report: (error: FieldIssue) => void;
  clear: (nextFocus?: string) => void;
}

/** 将校验失败或新增条目的焦点移到本抽屉内，避免相同字段名匹配到其他表单。 */
function useSettingsFields(initial: FieldIssue | null): SettingsFields {
  const fields = useRef<HTMLDivElement>(null);
  const [issue, setIssue] = useState(initial);
  const [focus, setFocus] = useState(initial?.field);
  useEffect(/** 等待新增输入框挂载后聚焦。 */ () => {
    if (!focus) return;
    const input = Array.from(fields.current?.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button[name]") ?? [])
      .find(/** 匹配稳定字段名。 */ field => field.name === focus);
    input?.focus();
  }, [focus, issue]);

  /** 保留本次错误并请求聚焦，输入后清除。 */
  function report(error: FieldIssue): void {
    setIssue(error);
    setFocus(error.field);
  }

  /** 清除旧错误，需要时把焦点转到新行。 */
  function clear(nextFocus?: string): void {
    setIssue(null);
    setFocus(nextFocus);
  }

  return { fields, issue, report, clear };
}

const { minPreferenceOptions, maxPreferenceOptions, maxPlatforms, maxAppUrlLength } = SHOP_ENTRY_LIMITS;

/** 按顾客最终看到的去空格文案定位偏好题不合规的具体字段。 */
function preferenceIssue(value: MemberPreference): FieldIssue {
  if (!value.question.trim()) return { field: "question", message: "请填写偏好问题。" };
  if (!memberPreferenceSchema.shape.question.safeParse(value.question).success) {
    return { field: "question", message: "偏好问题过长，请缩短后再试。" };
  }
  const labels = new Set<string>();
  for (const [index, option] of value.options.entries()) {
    const label = option.label.trim();
    const field = "option-" + option.id;
    if (!label) return { field, message: "请填写第 " + (index + 1) + " 个选项。" };
    if (labels.has(label)) return { field, message: "第 " + (index + 1) + " 个选项与前面的选项重复。" };
    if (!memberPreferenceSchema.shape.options.element.shape.label.safeParse(label).success) {
      return { field, message: "第 " + (index + 1) + " 个选项过长，请缩短后再试。" };
    }
    labels.add(label);
  }
  return { field: "question", message: "请检查偏好问题与选项。" };
}

/** 入会偏好题支持在开通前配置，空配置使用领域默认题，选项文字修改保留原有标识。 */
export function PreferenceDrawer({ initial, onApply, onDismiss, validateOnOpen }: SettingsProps<MemberPreference>): ReactElement {
  const [draft, setDraft] = useState(initial);
  const { fields, issue, report, clear } = useSettingsFields(
    validateOnOpen && !memberPreferenceSchema.safeParse(initial).success ? preferenceIssue(initial) : null,
  );
  const dirty = JSON.stringify(initial) !== JSON.stringify(draft);
  const { question, options } = draft;

  /** 在上限内增加一个空选项并定位，不把占位文案作为真实答案。 */
  function addOption(): void {
    const id = "option-" + createAnonymousId().slice(0, 20);
    setDraft({ question, options: [...options, { id, label: "" }] });
    clear("option-" + id);
  }

  /** 移除后优先聚焦下一项，删除最后一项时返回上一项。 */
  function removeOption(index: number): void {
    setDraft({ question, options: options.toSpliced(index, 1) });
    clear("option-" + (options[index + 1] ?? options[index - 1]).id);
  }

  /** 仅提交完整、唯一的偏好单选题。 */
  function apply(): void {
    const result = memberPreferenceSchema.safeParse(draft);
    if (!result.success) return report(preferenceIssue(draft));
    if (!dirty) return onDismiss();
    onApply(result.data);
  }

  return <EditorDrawer title="入会偏好问题" onDismiss={onDismiss} dirty={dirty} error={issue?.message} onApply={apply}>
    <div className={layout.fields} ref={fields}>
      <label className={styles.field}>偏好问题
        <input name="question" value={question} maxLength={memberPreferenceSchema.shape.question.maxLength ?? undefined}
          aria-invalid={issue?.field === "question"}
          onChange={/** 修改当前题目，固定的到店频率题不受影响。 */ event => {
            setDraft({ question: event.target.value, options });
            clear();
          }} />
      </label>
      <div className={layout.options}>
        <h3>选项 <small className={layout.note}>{minPreferenceOptions} 至 {maxPreferenceOptions} 个</small></h3>
        {options.map(/** 每个稳定选项对应一项输入和移除操作。 */ (option, index) =>
          <div className={layout.option} key={option.id}>
            <label className={styles.field}>
              <input name={"option-" + option.id} value={option.label} placeholder="填写选项" aria-label={"偏好选项 " + (index + 1)}
                maxLength={memberPreferenceSchema.shape.options.element.shape.label.maxLength ?? undefined}
                aria-invalid={issue?.field === "option-" + option.id}
                onChange={/** 修改单个选项文案。 */ event => {
                  setDraft({ question, options: options.with(index, { ...option, label: event.target.value }) });
                  clear();
                }} />
            </label>
            <button type="button" className={styles.subtleDanger} disabled={options.length <= minPreferenceOptions}
              aria-label={"移除偏好选项 " + (index + 1)}
              onClick={/** 删除指定的本地选项。 */ () => removeOption(index)}>移除</button>
          </div>)}
      </div>
      <button type="button" className="b-button-secondary" disabled={options.length >= maxPreferenceOptions}
        onClick={addOption}><Plus size={15} aria-hidden="true" />添加选项</button>
    </div>
  </EditorDrawer>;
}

/** 定位不符合门店分享协议的第一条评价地址。 */
function platformIssue(targets: ReviewTarget[]): FieldIssue | null {
  for (const target of targets) {
    const issue = reviewTargetIssue(target);
    if (issue) {
      const field = supportsBinding(target.platform) && (target.poiId || issue.field !== "webUrl") ? "rebind" : issue.field;
      return { field: target.platform + "-" + field, message: issue.message };
    }
  }
  if (targets.length > maxPlatforms) return { field: "", message: "最多可配置 " + maxPlatforms + " 个评价平台。" };
  return null;
}

const presetIds = new Set(REVIEW_PLATFORM_PRESETS.map(/** 自定义平台单独显示名称和应用地址。 */ preset => preset.id));

/** 绑定分店时使用整店草稿中的名称和地址，应用时只回传平台配置。 */
type PlatformProps = Omit<SettingsProps<ReviewTarget[]>, "initial"> & { merchant: Merchant };

/** 管理分享绑定与手动链接。待核对的分店不能随其他平台一起提交。 */
export function PlatformDrawer({ merchant, onApply, onDismiss, validateOnOpen }: PlatformProps): ReactElement {
  const initial = merchant.reviewTargets;
  const [draft, setDraft] = useState(initial);
  const [pending, setPending] = useState(false);
  const { fields, issue, report, clear } = useSettingsFields(validateOnOpen ? platformIssue(initial) : null);
  const dirty = JSON.stringify(initial) !== JSON.stringify(draft);
  const atLimit = draft.length >= maxPlatforms;

  /** 已有预设保留平台标识和顺序，仅首次填写时创建记录。 */
  function updatePreset(preset: ReviewPlatformPreset, url: string): void {
    const index = draft.findIndex(/** 按平台标识找到原配置。 */ entry => entry.platform === preset.id);
    const original = initial.find(/** 仅在恢复原网页时复用旧的应用地址。 */ entry => entry.platform === preset.id);
    const appUrl = original?.webUrl === url.trim() ? original.appUrl : undefined;
    if (!url.trim()) {
      if (index !== -1) setDraft(draft.toSpliced(index, 1));
    } else if (index !== -1) {
      setDraft(draft.with(index, { ...draft[index], webUrl: url, appUrl }));
    } else {
      setDraft([...draft, { id: original?.id ?? createAnonymousId(), platform: preset.id,
        displayName: preset.name, webUrl: url, appUrl }]);
    }
    clear();
  }

  /** 新平台只写入局部表单，等待用户填完名称和地址。 */
  function addPlatform(): void {
    const platform = "custom-" + createAnonymousId().slice(0, 24);
    setDraft([...draft, { id: createAnonymousId(), platform, displayName: "", webUrl: "" }]);
    clear(platform + "-displayName");
  }

  /** 更新自定义平台的可编辑字段，不允许修改业务标识。 */
  function update(index: number, patch: Partial<Pick<ReviewTarget, "displayName" | "webUrl" | "appUrl">>): void {
    const next = { ...draft[index], ...patch };
    if (patch.webUrl !== undefined) {
      const original = initial.find(/** 不将原分店的应用跳转带到新网页。 */ entry => entry.id === next.id);
      if (original?.appUrl && (!next.appUrl || next.appUrl === original.appUrl)) {
        next.appUrl = next.webUrl.trim() === original.webUrl ? original.appUrl : undefined;
      }
    }
    setDraft(draft.with(index, next));
    clear();
  }

  /** 校验 HTTPS 网页和可选应用地址后，一次性提交平台列表。 */
  function apply(): void {
    const next = draft.map(/** 保留原标识并规范化文本。 */ target => ({
      ...target, displayName: target.displayName.trim(), webUrl: target.webUrl.trim(), appUrl: target.appUrl?.trim() || undefined,
    }));
    const error = platformIssue(next);
    if (error) return report(error);
    if (!dirty) return onDismiss();
    onApply(next);
  }

  return <EditorDrawer title="第三方评价平台" onDismiss={onDismiss} dirty={dirty || pending}
    error={issue?.message} onApply={pending ? undefined : apply} cancelLabel="取消">
    <div className={layout.fields} ref={fields}>
      <ReviewBindings merchant={merchant} targets={draft} invalidField={issue?.field}
        onPendingChange={/** 解析和核对期间暂时隐藏整店应用入口。 */ editing => { clear(); setPending(editing); }}
        onChange={/** 仅在绑定确认、移除或修改旧链接后回写局部表单。 */ next => { setDraft(next); clear(); }} />
      {!pending && <div className={layout.custom}>
        <h3>其他平台</h3>
        {REVIEW_PLATFORM_PRESETS.map(/** 仅为手动平台提供网页输入。 */ preset => {
          if (supportsBinding(preset.id)) return null;
          const current = draft.find(/** 定位预设的已填值。 */ entry => entry.platform === preset.id);
          const field = preset.id + "-webUrl";
          return <label key={preset.id} className={styles.field}>{preset.name}门店链接
            <input name={field} type="url" placeholder="https://" value={current?.webUrl ?? ""} disabled={atLimit && !current}
              aria-invalid={issue?.field === field}
              onChange={/** 同步该预设的本地地址。 */ event => updatePreset(preset, event.target.value)} />
          </label>;
        })}
        {draft.map(/** 自定义平台保留独立可选的 App 跳转地址。 */ (target, index) => {
          if (presetIds.has(target.platform)) return null;
          const prefix = target.platform + "-";
          return <div key={target.id} className={layout.custom}>
            <label className={styles.field}>平台名称
              <input name={prefix + "displayName"} value={target.displayName} maxLength={40} placeholder="例如品牌官网"
                aria-invalid={issue?.field === prefix + "displayName"}
                onChange={/** 更新名称。 */ event => update(index, { displayName: event.target.value })} />
            </label>
            <label className={styles.field}>评价页面链接
              <input name={prefix + "webUrl"} type="url" placeholder="https://" value={target.webUrl}
                aria-invalid={issue?.field === prefix + "webUrl"}
                onChange={/** 更新网页地址。 */ event => update(index, { webUrl: event.target.value })} />
            </label>
            <label className={styles.field}>App 跳转地址（选填）
              <input name={prefix + "appUrl"} maxLength={maxAppUrlLength} placeholder="brand://review" value={target.appUrl ?? ""}
                aria-invalid={issue?.field === prefix + "appUrl"}
                onChange={/** 更新可选原生地址。 */ event => update(index, { appUrl: event.target.value || undefined })} />
            </label>
            <button type="button" className={styles.subtleDanger}
              onClick={/** 移除局部平台，取消抽屉可恢复。 */ () => {
                setDraft(draft.toSpliced(index, 1));
                clear();
              }}>移除自定义平台</button>
          </div>;
        })}
        <button type="button" className="b-button-secondary" disabled={atLimit}
          onClick={addPlatform}><Plus size={15} aria-hidden="true" />添加自定义评价平台</button>
        {atLimit && <small className={layout.note}>最多可配置 {maxPlatforms} 个评价平台。</small>}
      </div>}
    </div>
  </EditorDrawer>;
}
