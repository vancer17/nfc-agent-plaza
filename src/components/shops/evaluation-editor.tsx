/** 经营者配置通用和各评价项目专属的评价项、类型与照片。 */
"use client";

import { useState } from "react";
import { ArrowDown, ArrowUp, Armchair, Box, ChevronDown, DoorOpen, Package, Plus, Search, Trash2 } from "lucide-react";
import { CATALOG_ITEM_TYPE, type CatalogItem } from "@/domain/a1/schema";
import {
  CATALOG_ITEM_TYPE_OPTIONS,
  catalogItemTypeLabel,
  normalizedCatalogItemType,
  type CatalogItemDisplayType,
} from "@/domain/catalog-items";
import { orderedReviewTemplates } from "@/config/review-templates";
import { shopTagOptions, type ShopConfig, type ShopFact } from "@/domain/shops";
import { createAnonymousId } from "@/lib/anonymous-id";
import { ShopPhotoEditor } from "./photo-editor";
import { EditorDrawer } from "./editor-drawer";
import styles from "./stores.module.css";
import layout from "./catalog-album.module.css";

const ITEM_ICONS = {
  product: Box,
  space: DoorOpen,
  package: Package,
  service: Box,
  seat: Armchair,
  custom: Box,
} as const satisfies Record<CatalogItemDisplayType, typeof Box>;

type EditorProps = {
  shop: ShopConfig;
  onChange: (next: ShopConfig) => void;
  uploading: boolean;
  onUploadingChange: (busy: boolean) => void;
  onPhotosChange: (photos: ShopConfig["photos"]) => void;
};

/** 管理一组评价项的统计维度、顾客可选描述、启用状态和展示顺序。 */
function FactEditor({ shop, itemId, onChange }: Pick<EditorProps, "shop" | "onChange"> & { itemId: string | null }) {
  const [opened, setOpened] = useState<string | null>(null);
  const [templateId, setTemplateId] = useState("");
  const facts = shop.facts.filter((fact) => fact.itemId === itemId);
  const inherited = itemId ? shopTagOptions(shop, itemId).filter((fact) => fact.itemId === null) : [];
  const dimensionList = "dimensions-" + (itemId ?? "shop");
  const templates = orderedReviewTemplates(shop.merchant.category);
  const selectedTemplate = templates.find((template) => template.id === templateId);

  /** 修改当前评价项并保持其他项目与通用配置不变。 */
  function updateFact(id: string, patch: Partial<ShopFact>) {
    onChange({
      ...shop,
      facts: shop.facts.map((fact) => fact.itemId === itemId && fact.id === id ? { ...fact, ...patch } : fact),
    });
  }

  /** 在当前范围新增一项空白评价，统计维度可由经营者稍后补充。 */
  function addFact(dimension = "", label = "") {
    const id = createAnonymousId();
    onChange({ ...shop, facts: [...shop.facts, { id, itemId, dimension, label, enabled: true }] });
    setOpened(id);
  }

  /** 把显式选中的模板复制到通用评价项，已有同文案选项不重复添加。 */
  function importTemplate() {
    if (!selectedTemplate) return;
    const labels = new Set(facts.map((fact) => fact.label));
    const added = selectedTemplate.facts.filter((fact) => !labels.has(fact.label)).map((fact) => ({
      id: createAnonymousId(),
      itemId,
      dimension: fact.dimension,
      label: fact.label,
      enabled: true,
    }));
    if (added.length) onChange({ ...shop, facts: [...shop.facts, ...added] });
    setTemplateId("");
  }

  /** 在当前范围内交换两项的顺序，供顾客端按经营者期望展示。 */
  function moveFact(fact: ShopFact, sibling: ShopFact) {
    const ordered = [...shop.facts];
    const from = ordered.indexOf(fact);
    const to = ordered.indexOf(sibling);
    [ordered[from], ordered[to]] = [ordered[to], ordered[from]];
    onChange({ ...shop, facts: ordered });
  }

  return <section className={styles.section}>
    <h3>{itemId ? "项目专属评价项" : "通用评价项"}</h3>
    <p className={styles.hint}>{itemId ? "顾客选择这个项目后，可以勾选以下描述。" : "通用评价项适用于所有项目，顾客跳过项目时也可以选择。"}</p>
    {!itemId && <div className={styles.actions}>
      <label className={styles.field}>评价模板（可选）<select value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
        <option value="">选择评价模板</option>
        {templates.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
      </select></label>
      <button type="button" className="b-button-secondary" disabled={!selectedTemplate} onClick={importTemplate}>导入所选模板</button>
      {selectedTemplate && <small>{selectedTemplate.description} 导入后仍可修改或删除。</small>}
    </div>}
    <datalist id={dimensionList}>{Array.from(new Set(shop.facts.map((fact) => fact.dimension).filter(Boolean))).map((dimension) => <option key={dimension} value={dimension} />)}</datalist>
    {facts.length > 0 ? <div className={styles.facts}>{facts.map((fact, index) => <div key={fact.id} className={styles.fact}>
      <div className={styles.factHead}>
        <label className={styles.check} title={fact.enabled ? "停用此评价项" : "启用此评价项"}><input type="checkbox" checked={fact.enabled} aria-label={"启用 " + (fact.label || "新评价项")} onChange={(event) => updateFact(fact.id, { enabled: event.target.checked })} /></label>
        <button type="button" className={styles.factToggle} aria-expanded={opened === fact.id} onClick={() => setOpened(opened === fact.id ? null : fact.id)}>
          <span>{fact.label || "新评价项"}</span><small>{fact.dimension || "未分组"}</small><ChevronDown size={14} />
        </button>
        <button className={styles.iconBtn} type="button" disabled={index === 0} title="上移" aria-label={"上移 " + fact.label} onClick={() => moveFact(fact, facts[index - 1])}><ArrowUp size={15} /></button>
        <button className={styles.iconBtn} type="button" disabled={index === facts.length - 1} title="下移" aria-label={"下移 " + fact.label} onClick={() => moveFact(fact, facts[index + 1])}><ArrowDown size={15} /></button>
      </div>
      {opened === fact.id && <div className={styles.factBody}>
        <div className={styles.grid}>
          <label className={styles.field}>统计维度（选填）<input list={dimensionList} maxLength={40} value={fact.dimension} placeholder="例如：服务、环境" onChange={(event) => updateFact(fact.id, { dimension: event.target.value })} /></label>
          <label className={styles.field}>顾客可勾选描述<input maxLength={40} value={fact.label} placeholder="例如：服务态度友好" onChange={(event) => updateFact(fact.id, { label: event.target.value })} /></label>
        </div>
        <div className={styles.actions}>
          <button className={styles.textAction} type="button" disabled={!fact.dimension.trim()} onClick={() => addFact(fact.dimension)}>给此维度添加另一项描述</button>
          <button className={styles.subtleDanger} type="button" onClick={() => onChange({ ...shop, facts: shop.facts.filter((entry) => entry.itemId !== itemId || entry.id !== fact.id) })}><Trash2 size={14} />移除此评价项</button>
        </div>
      </div>}
    </div>)}</div> : <div className={layout.empty}><p>{itemId ? "尚未添加项目专属评价项" : "尚未添加通用评价项"}</p><small>{itemId ? "可直接添加，或让顾客使用上方通用评价项。" : "可手动添加，也可从模板一次导入。"}</small></div>}
    <div className={styles.actions}>
      <button type="button" className="b-button-secondary" onClick={() => addFact()}><Plus size={15} />添加评价项</button>
    </div>
    {inherited.length > 0 && <div className={styles.inherited}><b>同时适用的通用评价项</b><div className={styles.chips}>{inherited.map((fact) => <span key={fact.tagId}>{fact.label}</span>)}</div></div>}
  </section>;
}

/** 展示并维护门店评价项目；项目类型仅作为选填展示属性，不随行业写死。 */
export function EvaluationEditor({ shop, onChange, uploading, onUploadingChange, onPhotosChange }: EditorProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const [commonOpen, setCommonOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [type, setType] = useState<CatalogItemDisplayType | "all">("all");
  const [newId, setNewId] = useState<string | null>(null);
  const item = shop.items.find((entry) => entry.id === selected);
  const common = shop.facts.filter((fact) => !fact.itemId && fact.enabled);
  const toolsVisible = shop.items.length > 6;
  const term = toolsVisible ? query.trim().toLocaleLowerCase() : "";
  const activeType = toolsVisible ? type : "all";
  const visible = shop.items.filter((entry) => {
    const normalized = normalizedCatalogItemType(entry.type);
    return (activeType === "all" || normalized === activeType) && entry.name.toLocaleLowerCase().includes(term);
  });
  const availableTypes = new Set(shop.items.map((entry) => normalizedCatalogItemType(entry.type)));
  const typeOptions = CATALOG_ITEM_TYPE_OPTIONS.filter((option) => availableTypes.has(option.value));
  const photos = new Map<string, ShopConfig["photos"]>();
  for (const photo of shop.photos) {
    if (!photo.itemId) continue;
    const group = photos.get(photo.itemId);
    if (group) group.push(photo);
    else photos.set(photo.itemId, [photo]);
  }
  const factCounts = new Map<string, number>();
  for (const fact of shop.facts) {
    if (fact.itemId && fact.enabled) factCounts.set(fact.itemId, (factCounts.get(fact.itemId) ?? 0) + 1);
  }

  /** 新增通用项目，类型默认未分类；列表正在按某类型筛选时才沿用该类型。 */
  function addItem() {
    const id = createAnonymousId();
    const defaultType = activeType === "all" ? CATALOG_ITEM_TYPE.CUSTOM : activeType;
    onChange({ ...shop, items: [...shop.items, { id, merchantId: shop.merchant.id, type: defaultType, name: "", description: "" }] });
    setNewId(id);
    setSelected(id);
  }

  /** 修改当前项目的名称、说明或展示类型，保持稳定标识不变。 */
  function patchItem(changes: Partial<CatalogItem>) {
    if (item) onChange({ ...shop, items: shop.items.map((entry) => entry.id === item.id ? { ...entry, ...changes } : entry) });
  }

  /** 关闭新建抽屉时清理完全空白的项目，避免留下无名称记录。 */
  function closeItem() {
    if (item && item.id === newId && !item.name.trim() && !item.description.trim() && !item.typeLabel?.trim()
      && !shop.facts.some((fact) => fact.itemId === item.id) && !photos.has(item.id)) {
      onChange({ ...shop, items: shop.items.filter((entry) => entry.id !== item.id) });
    }
    setNewId(null);
    setSelected(null);
  }

  /** 删除项目及其专属评价项、照片；通用评价项保持不变。 */
  function removeItem() {
    if (!item || !window.confirm("从门店移除这个评价项目及其专属评价项、照片？保存后生效。")) return;
    onChange({
      ...shop,
      items: shop.items.filter((entry) => entry.id !== item.id),
      facts: shop.facts.filter((fact) => fact.itemId !== item.id),
      photos: shop.photos.filter((photo) => photo.itemId !== item.id),
    });
    setNewId(null);
    setSelected(null);
  }

  return <div className={styles.stack}>
    <section className={layout.panel}>
      <header className={layout.panelHead}>
        <div><h2>评价项目 <span className={layout.count}>({shop.items.length})</span></h2><p>顾客可以选择具体商品、服务或空间；不选择项目时也可使用通用评价。</p></div>
        <button type="button" className="b-button-primary" disabled={uploading} onClick={addItem}><Plus size={16} />添加评价项目</button>
      </header>
      <div className={layout.generalGroup} aria-label="通用评价">
        <div className={layout.generalHead}>
          <div><strong>通用评价</strong><small>不选择具体项目时使用，也适用于所有项目。</small></div>
          <button className={layout.textButton} type="button" onClick={() => setCommonOpen(true)}>{common.length ? "管理通用评价项" : "添加或导入通用评价项"}</button>
        </div>
        <div className={layout.chipList}>{common.slice(0, 6).map((fact) => <span className={layout.pill} key={fact.id}>{fact.label}</span>)}
          {common.length === 0 && <small>尚未启用通用评价项，可从模板导入或手动添加。</small>}{common.length > 6 && <small>共 {common.length} 项</small>}</div>
      </div>
      {toolsVisible && <div className={layout.toolbar}>
        <label className={layout.search}><Search size={16} /><input aria-label="搜索评价项目" placeholder="搜索评价项目" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        {typeOptions.length > 1 && <select className={layout.select} aria-label="按项目类型筛选" value={type} onChange={(event) => setType(event.target.value as typeof type)}>
          <option value="all">全部类型</option>{typeOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>}
      </div>}
      {visible.length ? <table className={layout.table}><thead><tr><th scope="col">项目名称</th><th scope="col">项目类型</th><th scope="col">专属评价项</th><th scope="col">项目照片</th><th scope="col">操作</th></tr></thead>
        <tbody>{visible.map((entry) => {
          const pictures = photos.get(entry.id) ?? [];
          const thumb = pictures.find((photo) => photo.visible) ?? pictures[0];
          const normalized = normalizedCatalogItemType(entry.type);
          const Icon = ITEM_ICONS[normalized];
          const name = entry.name || "未命名项目";
          return <tr key={entry.id}>
            <th scope="row"><div className={layout.identity}><span className={layout.thumb} data-kind={normalized}>
              {thumb ? /* eslint-disable-next-line @next/next/no-img-element -- 私有缩略图需要携带经营者凭证。 */
                <img alt="" src={`/api/merchant/shops/${encodeURIComponent(shop.merchant.id)}/photos/${thumb.id}?size=thumb`} /> : <Icon size={19} />}
            </span><strong>{name}</strong></div></th>
            <td><span className={layout.pill}>{catalogItemTypeLabel(entry)}</span></td><td data-label="专属评价项">{factCounts.get(entry.id) ?? 0} 项</td><td data-label="照片">{pictures.length} 张</td>
            <td><button type="button" className={layout.textButton} aria-label={"管理" + name} onClick={() => setSelected(entry.id)}>管理</button></td>
          </tr>;
        })}</tbody></table> : <div className={layout.empty}><p>{shop.items.length ? "未找到符合条件的评价项目" : "尚未添加评价项目"}</p>
          {shop.items.length > 0 && toolsVisible && <button type="button" className={layout.textButton} onClick={() => { setQuery(""); setType("all"); }}>清除筛选</button>}
          {shop.items.length === 0 && <small>先添加一个顾客能够辨认的具体项目，也可以只配置通用评价项。</small>}
        </div>}
    </section>
    {commonOpen && <EditorDrawer title="通用评价项" onDismiss={() => setCommonOpen(false)}>
      <FactEditor shop={shop} itemId={null} onChange={onChange} />
    </EditorDrawer>}
    {item && <EditorDrawer title={item.name || "添加评价项目"} locked={uploading} onDismiss={closeItem}
      footer={<button className={styles.subtleDanger} type="button" disabled={uploading} onClick={removeItem}><Trash2 size={15} />移除评价项目</button>}>
      <section className={layout.formBlock}><h3>项目资料</h3>
        <div className={styles.grid}>
          <label className={styles.field}>项目名称<input maxLength={80} value={item.name} placeholder="填写顾客熟悉的名称" onChange={(event) => patchItem({ name: event.target.value })} /></label>
          <label className={styles.field}>项目类型<select value={normalizedCatalogItemType(item.type)} onChange={(event) => patchItem({ type: event.target.value as CatalogItemDisplayType, typeLabel: undefined })}>
            {CATALOG_ITEM_TYPE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select></label>
          <label className={styles.field}>类型显示名称（选填）<input maxLength={24} value={item.typeLabel ?? ""} placeholder="例如：餐品、房型、护理项目" onChange={(event) => patchItem({ typeLabel: event.target.value || undefined })} /></label>
          <label className={styles.field}>项目说明（选填）<input maxLength={300} value={item.description} onChange={(event) => patchItem({ description: event.target.value })} /></label>
        </div>
      </section>
      <FactEditor key={"facts:" + item.id} shop={shop} itemId={item.id} onChange={onChange} />
      <ShopPhotoEditor key={"photos:" + item.id} shopId={shop.merchant.id} itemId={item.id} photos={shop.photos} onChange={onPhotosChange} onUploadingChange={onUploadingChange} />
    </EditorDrawer>}
  </div>;
}
