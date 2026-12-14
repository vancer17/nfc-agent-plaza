/** 经营者配置门店通用和各评价对象专属的事实选项与照片。 */
"use client";

import { useState } from "react";
import { ArrowDown, ArrowUp, Armchair, Box, ChevronDown, DoorOpen, Package, Plus, Search, Trash2, Utensils } from "lucide-react";
import type { CatalogItem } from "@/domain/a1/schema";
import { shopTagOptions, type ShopConfig, type ShopFact } from "@/domain/shops";
import { createAnonymousId } from "@/lib/anonymous-id";
import { ShopPhotoEditor } from "./photo-editor";
import { EditorDrawer } from "./editor-drawer";
import styles from "./stores.module.css";
import layout from "./catalog-album.module.css";

const ITEM_ICONS = { dish: Utensils, room: DoorOpen, package: Package, service: Box, seat: Armchair } as const;

const ITEM_TYPES: Record<CatalogItem["type"], string> = {
  dish: "菜品", room: "房间或包厢", package: "套餐", service: "服务", seat: "机位或座位",
};

type EditorProps = {
  shop: ShopConfig;
  onChange: (next: ShopConfig) => void;
  uploading: boolean;
  onUploadingChange: (busy: boolean) => void;
  onPhotosChange: (photos: ShopConfig["photos"]) => void;
};

/** 管理一组事实的维度、顾客可选描述、启用状态和展示顺序。 */
function FactEditor({ shop, itemId, onChange }: Pick<EditorProps, "shop" | "onChange"> & { itemId: string | null }) {
  const [opened, setOpened] = useState<string | null>(null);
  const [preset, setPreset] = useState("");
  const facts = shop.facts.filter((fact) => fact.itemId === itemId);
  const common = shop.facts.filter((fact) => fact.itemId === null);
  const choices = common.filter((fact) => !fact.enabled && !facts.some((existing) => existing.dimension === fact.dimension && existing.label === fact.label));
  const inherited = itemId ? shopTagOptions(shop, itemId).filter((fact) => fact.itemId === null) : [];
  const dimensionList = "dimensions-" + (itemId ?? "shop");

  function updateFact(id: string, patch: Partial<ShopFact>) {
    onChange({ ...shop, facts: shop.facts.map((fact) => fact.itemId === itemId && fact.id === id ? { ...fact, ...patch } : fact) });
  }

  function addFact(dimension = "", label = "") {
    const id = createAnonymousId();
    onChange({ ...shop, facts: [...shop.facts, { id, itemId, dimension, label, enabled: true }] });
    setOpened(id);
  }

  function moveFact(fact: ShopFact, sibling: ShopFact) {
    const ordered = [...shop.facts];
    const from = ordered.indexOf(fact);
    const to = ordered.indexOf(sibling);
    [ordered[from], ordered[to]] = [ordered[to], ordered[from]];
    onChange({ ...shop, facts: ordered });
  }

  return <section className={styles.section}>
    <h3>{itemId ? "对象专属事实" : "门店通用事实"}</h3>
    <p className={styles.hint}>{itemId ? "顾客选择这个对象后，可以勾选以下描述。" : "通用事实适用于所有评价对象，也可在顾客跳过对象时选择。"}</p>
    <datalist id={dimensionList}>{Array.from(new Set(shop.facts.map((fact) => fact.dimension).filter(Boolean))).map((dimension) => <option key={dimension} value={dimension} />)}</datalist>
    <div className={styles.facts}>{facts.map((fact, index) => <div key={fact.id} className={styles.fact}>
      <div className={styles.factHead}>
        <label className={styles.check} title={fact.enabled ? "停用此选项" : "启用此选项"}><input type="checkbox" checked={fact.enabled} aria-label={"启用 " + (fact.label || "新选项")} onChange={(e) => updateFact(fact.id, { enabled: e.target.checked })} /></label>
        <button type="button" className={styles.factToggle} aria-expanded={opened === fact.id} onClick={() => setOpened(opened === fact.id ? null : fact.id)}>
          <span>{fact.label || "新事实选项"}</span><small>{fact.dimension || "未填写维度"}</small><ChevronDown size={14} />
        </button>
        <button className={styles.iconBtn} type="button" disabled={index === 0} title="上移" aria-label={"上移 " + fact.label} onClick={() => moveFact(fact, facts[index - 1])}><ArrowUp size={15} /></button>
        <button className={styles.iconBtn} type="button" disabled={index === facts.length - 1} title="下移" aria-label={"下移 " + fact.label} onClick={() => moveFact(fact, facts[index + 1])}><ArrowDown size={15} /></button>
      </div>
      {opened === fact.id && <div className={styles.factBody}>
        <div className={styles.grid}>
          <label className={styles.field}>维度名称<input list={dimensionList} maxLength={40} value={fact.dimension} placeholder="例如：桌面深度" onChange={(e) => updateFact(fact.id, { dimension: e.target.value })} /></label>
          <label className={styles.field}>顾客可选描述<input maxLength={40} value={fact.label} placeholder="例如：键盘前面放得下手臂" onChange={(e) => updateFact(fact.id, { label: e.target.value })} /></label>
        </div>
        <div className={styles.actions}>
          <button className={styles.textAction} type="button" disabled={!fact.dimension.trim()} onClick={() => addFact(fact.dimension)}>给此维度添加另一种描述</button>
          <button className={styles.subtleDanger} type="button" onClick={() => onChange({ ...shop, facts: shop.facts.filter((entry) => entry.itemId !== itemId || entry.id !== fact.id) })}><Trash2 size={14} />移除此选项</button>
        </div>
      </div>}
    </div>)}</div>
    <div className={styles.actions}>
      <button type="button" className="b-button-secondary" onClick={() => addFact()}><Plus size={15} />添加事实选项</button>
      {itemId && choices.length > 0 && <>
        <select className={styles.select} value={preset} aria-label="行业预设选项" onChange={(e) => setPreset(e.target.value)}>
          <option value="">选择行业预设</option>{choices.map((fact) => <option key={fact.id} value={fact.id}>{fact.dimension} · {fact.label}</option>)}
        </select>
        <button className={styles.textAction} type="button" disabled={!choices.some((fact) => fact.id === preset)} onClick={() => {
          const original = choices.find((fact) => fact.id === preset);
          if (original) addFact(original.dimension, original.label);
          setPreset("");
        }}>加入对象</button>
      </>}
    </div>
    {inherited.length > 0 && <div className={styles.inherited}><b>同时适用的门店通用事实</b><div className={styles.chips}>{inherited.map((fact) => <span key={fact.tagId}>{fact.label}</span>)}</div></div>}
  </section>;
}

/** 在门店对象清单中查找项目，选中后仅编辑该项目的资料、事实及照片。 */
export function EvaluationEditor({ shop, onChange, uploading, onUploadingChange, onPhotosChange }: EditorProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const [commonOpen, setCommonOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [type, setType] = useState<CatalogItem["type"] | "all">("all");
  const [newId, setNewId] = useState<string | null>(null);
  const item = shop.items.find((entry) => entry.id === selected);
  const types = { ...ITEM_TYPES,
    room: shop.merchant.category === "hotel" ? "房型" : "包厢",
    seat: shop.merchant.category === "internet_cafe" ? "机位" : "座位",
  };
  const common = shop.facts.filter((fact) => !fact.itemId && fact.enabled);
  const term = query.trim().toLocaleLowerCase();
  const visible = shop.items.filter((entry) => (type === "all" || entry.type === type) && entry.name.toLocaleLowerCase().includes(term));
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

  function addItem() {
    const id = createAnonymousId();
    const category = shop.merchant.category;
    const defaultType = category === "restaurant" ? "dish" : category === "internet_cafe" ? "seat" : "room";
    onChange({ ...shop, items: [...shop.items, { id, merchantId: shop.merchant.id, type: type === "all" ? defaultType : type, name: "", description: "" }] });
    setNewId(id);
    setSelected(id);
  }

  function patchItem(changes: Partial<CatalogItem>) {
    if (item) onChange({ ...shop, items: shop.items.map((entry) => entry.id === item.id ? { ...entry, ...changes } : entry) });
  }

  function closeItem() {
    if (item && item.id === newId && !item.name.trim() && !item.description.trim()
      && !shop.facts.some((fact) => fact.itemId === item.id) && !photos.has(item.id)) {
      onChange({ ...shop, items: shop.items.filter((entry) => entry.id !== item.id) });
    }
    setNewId(null);
    setSelected(null);
  }

  function removeItem() {
    if (!item || !window.confirm("从门店移除这个评价对象及其专属选项、照片？保存后生效。")) return;
    onChange({
      ...shop, items: shop.items.filter((entry) => entry.id !== item.id),
      facts: shop.facts.filter((fact) => fact.itemId !== item.id),
      photos: shop.photos.filter((photo) => photo.itemId !== item.id),
    });
    setNewId(null);
    setSelected(null);
  }

  return <div className={styles.stack}>
    <section className={layout.panel}>
      <header className={layout.panelHead}>
        <div><h2>对象清单 <span className={layout.count}>({shop.items.length})</span></h2><p>顾客可选择本次到店涉及的项目。</p></div>
        <button type="button" className="b-button-primary" disabled={uploading} onClick={addItem}><Plus size={16} />添加评价对象</button>
      </header>
      {shop.items.length > 0 && <div className={layout.toolbar}>
        <label className={layout.search}><Search size={16} /><input aria-label="搜索对象名称" placeholder="搜索对象名称" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <select className={layout.select} aria-label="按对象类型筛选" value={type} onChange={(event) => setType(event.target.value as typeof type)}>
          <option value="all">全部类型</option>{Object.entries(types).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>}
      {visible.length ? <table className={layout.table}><thead><tr><th scope="col">对象名称</th><th scope="col">对象类型</th><th scope="col">启用专属事实</th><th scope="col">对象照片</th><th scope="col">操作</th></tr></thead>
        <tbody>{visible.map((entry) => {
          const pictures = photos.get(entry.id) ?? [];
          const thumb = pictures.find((photo) => photo.visible) ?? pictures[0];
          const Icon = ITEM_ICONS[entry.type];
          const name = entry.name || "未命名对象";
          return <tr key={entry.id}>
            <th scope="row"><div className={layout.identity}><span className={layout.thumb} data-kind={entry.type}>
              {thumb ? /* eslint-disable-next-line @next/next/no-img-element -- 私有缩略图需要携带经营者凭证。 */
                <img alt="" src={`/api/merchant/shops/${encodeURIComponent(shop.merchant.id)}/photos/${thumb.id}?size=thumb`} /> : <Icon size={19} />}
            </span><strong>{name}</strong></div></th>
            <td><span className={layout.pill}>{types[entry.type]}</span></td><td data-label="专属事实">{factCounts.get(entry.id) ?? 0} 项</td><td data-label="照片">{pictures.length} 张</td>
            <td><button type="button" className={layout.textButton} aria-label={"管理" + name} onClick={() => setSelected(entry.id)}>管理</button></td>
          </tr>;
        })}</tbody></table> : <div className={layout.empty}><p>{shop.items.length ? "未找到符合条件的评价对象" : "尚未添加评价对象"}</p>
          {shop.items.length > 0 && <button type="button" className={layout.textButton} onClick={() => { setQuery(""); setType("all"); }}>清除筛选</button>}</div>}
    </section>
    <section className={layout.panel}>
      <header className={layout.panelHead}><div><h2>门店通用事实</h2><p>适用于本店所有评价对象。</p></div>
        <button className={layout.textButton} type="button" onClick={() => setCommonOpen(true)}>管理通用事实</button></header>
      <div className={layout.chipList}>{common.slice(0, 6).map((fact) => <span className={layout.pill} key={fact.id}>{fact.label}</span>)}
        {common.length === 0 && <small>尚未启用通用事实</small>}{common.length > 6 && <small>共 {common.length} 项</small>}</div>
    </section>
    {commonOpen && <EditorDrawer title="门店通用事实" onDismiss={() => setCommonOpen(false)}>
      <FactEditor shop={shop} itemId={null} onChange={onChange} />
    </EditorDrawer>}
    {item && <EditorDrawer title={item.name || "添加评价对象"} locked={uploading} onDismiss={closeItem}
      footer={<button className={styles.subtleDanger} type="button" disabled={uploading} onClick={removeItem}><Trash2 size={15} />移除评价对象</button>}>
      <section className={layout.formBlock}><h3>对象资料</h3>
        <div className={styles.grid}>
          <label className={styles.field}>对象名称<input maxLength={80} value={item.name} placeholder="填写顾客熟悉的名称" onChange={(event) => patchItem({ name: event.target.value })} /></label>
          <label className={styles.field}>对象类型<select value={item.type} onChange={(event) => patchItem({ type: event.target.value as CatalogItem["type"] })}>{Object.entries(types).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
        </div>
        <label className={styles.field}>对象说明（选填）<input maxLength={300} value={item.description} onChange={(event) => patchItem({ description: event.target.value })} /></label>
      </section>
      <FactEditor key={"facts:" + item.id} shop={shop} itemId={item.id} onChange={onChange} />
      <ShopPhotoEditor key={"photos:" + item.id} shopId={shop.merchant.id} itemId={item.id} photos={shop.photos} onChange={onPhotosChange} onUploadingChange={onUploadingChange} />
    </EditorDrawer>}
  </div>;
}
