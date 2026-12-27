/** 门店与项目共用的标签编辑字段，只修改所属抽屉的局部草稿。 */
"use client";

import { useEffect, useId, useRef, useState, type ChangeEvent, type ReactElement } from "react";
import { ArrowDown, ArrowUp, ChevronDown, Plus, Trash2 } from "lucide-react";
import { orderedReviewTemplates, type ReviewTemplate, type ReviewTemplateFact } from "@/config/review-templates";
import { shopTagOptions, type ShopConfig, type ShopFact } from "@/domain/shops";
import { createAnonymousId } from "@/lib/anonymous-id";
import styles from "./stores.module.css";
import layout from "./catalog-album.module.css";

/** 标签字段的作用域及验证失败时要展开的条目。 */
interface TagFieldsProps {
  shop: ShopConfig;
  itemId: string | null;
  onChange: (facts: ShopFact[]) => void;
  invalid?: string;
}

/** 修改选定范围的标签，保留其他范围的顺序和同名标签。 */
export function TagFields({ shop, itemId, onChange, invalid }: TagFieldsProps): ReactElement {
  const [opened, setOpened] = useState<string | null>(null);
  const [templateId, setTemplateId] = useState("");
  const [imported, setImported] = useState("");
  const labelField = useRef<HTMLInputElement>(null);
  const dimensionList = useId();
  const facts: ShopFact[] = [];
  const dimensions = new Set<string>();
  for (const fact of shop.facts) {
    if (fact.itemId === itemId) facts.push(fact);
    if (fact.dimension) dimensions.add(fact.dimension);
  }
  const inherited = itemId ? shopTagOptions(shop, itemId).filter(
    /** 仅展示未被项目专属标签覆盖的全店标签。 */
    (option): boolean => option.itemId === null,
  ) : [];
  const templates = orderedReviewTemplates(shop.merchant.category);
  const selectedTemplate = templates.find(
    /** 按显式选择的模板编号取导入内容。 */
    (template: ReviewTemplate): boolean => template.id === templateId,
  );
  const expanded = invalid ?? opened;

  useEffect(
    /** 新增、展开或校验失败时聚焦可改正的输入框。 */
    (): void => { labelField.current?.focus(); },
    [expanded, invalid],
  );

  /** 只替换当前标签，旧数据允许不同范围使用同一编号。 */
  function update(fact: ShopFact, patch: Partial<ShopFact>): void {
    const next = [...shop.facts];
    next[next.indexOf(fact)] = { ...fact, ...patch };
    if (patch.enabled === undefined) setOpened(fact.id);
    onChange(next);
  }

  /** 以新编号插入可编辑的空白标签。 */
  function add(dimension = ""): void {
    const id = createAnonymousId();
    setOpened(id);
    onChange([...shop.facts, { id, itemId, dimension, label: "", enabled: true }]);
  }

  /** 只导入缺少的全店标签，不覆盖已经停用的同名项。 */
  function importTemplate(): void {
    if (!selectedTemplate) return;
    const labels = new Set<string>();
    for (const fact of facts) labels.add(fact.label.trim());
    const added = selectedTemplate.facts.filter(
      /** 忽略已有标签。 */
      (fact: ReviewTemplateFact): boolean => !labels.has(fact.label),
    ).map(
      /** 为导入的模板行分配门店标签编号。 */
      (fact: ReviewTemplateFact): ShopFact => ({ ...fact, id: createAnonymousId(), itemId, enabled: true }),
    );
    if (added.length) onChange([...shop.facts, ...added]);
    setImported(added.length ? `已添加 ${added.length} 个标签` : "所选模板中的标签已存在");
    setTemplateId("");
  }

  /** 交换本范围相邻标签的展示顺序。 */
  function move(fact: ShopFact, sibling: ShopFact): void {
    const ordered = [...shop.facts];
    const from = ordered.indexOf(fact);
    const to = ordered.indexOf(sibling);
    [ordered[from], ordered[to]] = [ordered[to], ordered[from]];
    onChange(ordered);
  }

  /** 为每个标签提供独立状态、顺序和编辑控件。 */
  function renderFact(fact: ShopFact, index: number): ReactElement {
    const label = fact.label || "新标签";
    const open = expanded === fact.id;
    /** 切换顾客可见性，保留原标签标识。 */
    function toggleEnabled(event: ChangeEvent<HTMLInputElement>): void {
      update(fact, { enabled: event.target.checked });
    }
    /** 从当前抽屉中移除标签。 */
    function remove(): void {
      const next = [...shop.facts];
      next.splice(next.indexOf(fact), 1);
      onChange(next);
    }
    return <div key={fact.id} className={styles.fact}>
      <div className={styles.factHead}>
        <label className={styles.check} title={fact.enabled ? "停用标签" : "启用标签"}>
          <input type="checkbox" checked={fact.enabled} aria-label={"启用 " + label} onChange={toggleEnabled} />
        </label>
        <button type="button" className={styles.factToggle} aria-expanded={open}
          onClick={/** 切换标签编辑区。 */ (): void => setOpened(open ? null : fact.id)}>
          <span>{label}</span>{fact.dimension && <small>{fact.dimension}</small>}<ChevronDown size={14} />
        </button>
        <button className={styles.iconBtn} type="button" disabled={index === 0} title="上移" aria-label={"上移 " + label}
          onClick={/** 与上个标签交换。 */ (): void => move(fact, facts[index - 1])}><ArrowUp size={15} /></button>
        <button className={styles.iconBtn} type="button" disabled={index === facts.length - 1} title="下移" aria-label={"下移 " + label}
          onClick={/** 与下个标签交换。 */ (): void => move(fact, facts[index + 1])}><ArrowDown size={15} /></button>
      </div>
      {open && <div className={styles.factBody}>
        <div className={styles.grid}>
          <label className={styles.field}>标签内容<input ref={labelField} maxLength={40} value={fact.label}
            aria-invalid={invalid === fact.id} placeholder="例如，服务态度友好"
            onChange={/** 编辑顾客看到的描述。 */ (event: ChangeEvent<HTMLInputElement>): void => update(fact, { label: event.target.value })} /></label>
          <label className={styles.field}>统计维度（选填）<input list={dimensionList} maxLength={40} value={fact.dimension}
            placeholder="例如，服务或环境"
            onChange={/** 修改统计分组。 */ (event: ChangeEvent<HTMLInputElement>): void => update(fact, { dimension: event.target.value })} /></label>
        </div>
        <div className={styles.actions}>
          {fact.dimension.trim() && <button className={styles.textAction} type="button"
            onClick={/** 沿用当前统计分组。 */ (): void => add(fact.dimension)}>添加同维度标签</button>}
          <button className={styles.subtleDanger} type="button" onClick={remove}><Trash2 size={14} />移除标签</button>
        </div>
      </div>}
    </div>;
  }

  return <section className={itemId ? styles.section : styles.stack}>
    {!itemId && <div className={layout.template}>
      <label className={styles.field}>评价模板（可选）<select value={templateId}
        onChange={/** 更换待导入模板。 */ (event: ChangeEvent<HTMLSelectElement>): void => { setTemplateId(event.target.value); setImported(""); }}>
        <option value="">选择评价模板</option>
        {templates.map(/** 按所属行业推荐顺序展示。 */ (template: ReviewTemplate): ReactElement =>
          <option key={template.id} value={template.id}>{template.name}</option>)}
      </select></label>
      <button type="button" className="b-button-secondary" disabled={!selectedTemplate} onClick={importTemplate}>导入模板</button>
      {imported && <small role="status">{imported}</small>}
    </div>}
    <div className={layout.tagHeader}>
      <h3>{itemId ? "专属标签" : "评价标签"} <span className={layout.count}>({facts.length})</span></h3>
      <button type="button" className="b-button-secondary" onClick={/** 添加独立标签。 */ (): void => add()}><Plus size={15} />添加标签</button>
    </div>
    <datalist id={dimensionList}>{Array.from(dimensions,
      /** 复用门店已有统计分组。 */
      (dimension: string): ReactElement => <option key={dimension} value={dimension} />,
    )}</datalist>
    {facts.length > 0 && <div className={styles.facts}>{facts.map(renderFact)}</div>}
    {inherited.length > 0 && <div className={styles.inherited}><b>同时适用的全店标签</b>
      <div className={styles.chips}>{inherited.map(
        /** 继承标签仅展示，在全店标签中编辑。 */
        (fact): ReactElement => <span key={fact.tagId}>{fact.label}</span>,
      )}</div></div>}
  </section>;
}
