/** 门店工作台的本店项目和全店标签。项目、标签及关联照片只在抽屉确认时合并到门店草稿。 */
"use client";

import { useEffect, useRef, useState, type ChangeEvent, type ReactElement } from "react";
import { Armchair, Box, DoorOpen, Package, Plus, Search, Trash2 } from "lucide-react";
import { CATALOG_ITEM_TYPE, type CatalogItem } from "@/domain/a1/schema";
import { priceText } from "@/domain/catalog-price";
import {
  CATALOG_ITEM_TYPE_OPTIONS, catalogItemTypeLabel, normalizedCatalogItemType, type CatalogItemDisplayType,
} from "@/domain/catalog-items";
import { SHOP_CATALOG_LIMITS, selectItemCover, shopConfigSchema, shopFactSchema, type ShopConfig, type ShopFact, type ShopPhoto } from "@/domain/shops";
import { createAnonymousId } from "@/lib/anonymous-id";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import { ConfirmDialog } from "@/components/merchant-shell/confirm-dialog";
import { CatalogPriceFields, priceDraft, readPrice } from "./catalog-price-fields";
import { CoverFrame } from "./cover-frame";
import { ShopPhotoEditor } from "./photo-editor";
import { StoreVision } from "@/components/vision/store-vision";
import { TagFields } from "./tag-fields";
import { hasStoreChanges } from "./store-draft";
import { shopPhotoUrl } from "./store-gallery";
import styles from "./stores.module.css";
import layout from "./catalog-album.module.css";

const ITEM_ICONS = {
  /** 商品。 */
  product: Box,
  /** 场地。 */
  space: DoorOpen,
  /** 套餐。 */
  package: Package,
  /** 服务。 */
  service: Box,
  /** 座位。 */
  seat: Armchair,
  /** 自定义类型。 */
  custom: Box,
} as const satisfies Record<CatalogItemDisplayType, typeof Box>;

/** 全店标签抽屉接收门店草稿及发布校验反馈。 */
interface TagEditorProps {
  shop: ShopConfig;
  onChange: (next: ShopConfig) => void;
  onDismiss: () => void;
  initialError?: string;
}

/** 本店项目列表允许整店保存时打开待修正的旧草稿项目。 */
interface EditorProps extends Pick<TagEditorProps, "shop" | "onChange"> {
  uploading: boolean;
  onUploadingChange: (busy: boolean) => void;
  openItemId?: string | null;
  onItemClose?: () => void;
}

/** 无项目时只维护全店标签，项目详情额外维护专属照片。 */
interface ScopeProps extends TagEditorProps {
  original?: CatalogItem;
  uploading?: boolean;
  onUploadingChange?: EditorProps["onUploadingChange"];
}

/** 标签校验错误携带范围内稳定编号，用于展开对应字段。 */
interface TagIssue {
  message: string;
  id?: string;
  itemId?: string | null;
}

/** 标签在同一范围内必须有内容且不能重名，允许专属标签覆盖同名全店标签。 */
export function labelIssue(facts: ShopFact[], itemId?: string | null): TagIssue | undefined {
  const labels = new Set<string>();
  for (const fact of facts) {
    if (itemId !== undefined && fact.itemId !== itemId) continue;
    const scope = { id: fact.id, itemId: fact.itemId };
    const label = fact.label.trim();
    const key = JSON.stringify([fact.itemId, label]);
    if (!label) return { ...scope, message: "请填写标签内容。" };
    if (labels.has(key)) return { ...scope, message: "标签内容重复，请修改或移除。" };
    if (!shopFactSchema.safeParse(fact).success) return { ...scope, message: "请检查标签内容与统计维度。" };
    labels.add(key);
  }
}

/** 将应用配置中的全店标签作为独立编辑入口。 */
export function StoreTagEditor(props: TagEditorProps): ReactElement {
  return <ScopeDrawer {...props} />;
}

/** 抽屉持有项目内容及照片副本，取消和关闭丢弃全部未应用的子编辑。 */
function ScopeDrawer({ shop, original, onChange, onDismiss, initialError, uploading, onUploadingChange }: ScopeProps): ReactElement {
  const [item, setItem] = useState(original);
  const initialPrice = priceDraft(original?.price);
  const [price, setPrice] = useState(initialPrice);
  const [draftPhotos, setPhotos] = useState(shop.photos);
  // 编辑全店标签期间，门店相册可能仍有完成上传的照片。
  const photos = original ? draftPhotos : shop.photos;
  const [facts, setFacts] = useState(shop.facts);
  const [removing, setRemoving] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const itemId = original?.id ?? null;
  const [error, setError] = useState<TagIssue | undefined>(
    /** 旧草稿包含无效标签时直接展开需修正的标签。 */
    (): TagIssue | undefined => labelIssue(shop.facts, itemId) ?? (initialError ? { message: initialError } : undefined),
  );
  const itemIndex = shop.items.findIndex(/** 按稳定标识定位原项目。 */ (entry: CatalogItem): boolean => entry.id === itemId);
  const exists = itemIndex >= 0;
  const missingName = exists && !original?.name.trim();
  useEffect(
    /** 恢复旧草稿时，优先定位缺少名称的项目。 */
    (): void => { if (missingName) nameInput.current?.focus(); },
    [missingName],
  );
  const dirty = JSON.stringify(item) !== JSON.stringify(original) || JSON.stringify(price) !== JSON.stringify(initialPrice)
    || hasStoreChanges({ ...shop, facts, photos }, shop);

  /** 写入项目局部字段，保留稳定编号和未修改的历史类型。 */
  function patch(changes: Partial<CatalogItem>): void {
    if (item) setItem({ ...item, ...changes });
    setError(undefined);
  }

  /** 将显示类型选项映射回稳定类型。 */
  function chooseType(event: ChangeEvent<HTMLSelectElement>): void {
    for (const option of CATALOG_ITEM_TYPE_OPTIONS) {
      if (option.value === event.target.value) patch({ type: option.value });
    }
  }

  /** 归一化当前范围的标签，其他项目及停用标签继续保留。 */
  function apply(): void {
    if (item && !item.name.trim()) {
      setError({ message: "请填写项目名称。" });
      nameInput.current?.focus();
      return;
    }
    const issue = labelIssue(facts, itemId);
    if (issue) { setError(issue); return; }
    if (!dirty) { onDismiss(); return; }
    const next = { ...shop, photos, facts: facts.map(
      /** 仅裁剪当前作用域的首尾空格。 */
      (fact: ShopFact): ShopFact => fact.itemId === itemId
        ? { ...fact, label: fact.label.trim(), dimension: fact.dimension.trim() } : fact,
    ) };
    if (item) {
      const quote = readPrice(price);
      if (typeof quote === "string") { setError({ message: quote }); return; }
      const normalized = { ...item, name: item.name.trim(), description: item.description.trim() };
      if (item.price || quote.kind !== "none") normalized.price = quote;
      if (item.publicDescription !== undefined) normalized.publicDescription = item.publicDescription.trim();
      if (normalized.typeLabel !== undefined) normalized.typeLabel = normalized.typeLabel.trim() || undefined;
      next.items = [...shop.items];
      if (exists) next.items[itemIndex] = normalized;
      else next.items.push(normalized);
      if (!shopConfigSchema.shape.items.element.safeParse(normalized).success) {
        setError({ message: "请检查项目名称与说明。" });
        return;
      }
      if (!exists && next.items.length > SHOP_CATALOG_LIMITS.items) {
        setError({ message: "项目数量已达上限。" });
        return;
      }
    }
    if (next.facts.length > SHOP_CATALOG_LIMITS.facts) {
      setError({ message: "标签数量已达上限，请移除部分标签。" });
      return;
    }
    if (hasStoreChanges(next, shop)) onChange(next);
    onDismiss();
  }

  /** 确认后仅移除该项目及其专属标签和照片，保留全店配置。 */
  function remove(): void {
    if (!original || !exists) return;
    onChange({
      ...shop,
      items: shop.items.filter(/** 保留其他项目。 */ (entry: CatalogItem): boolean => entry.id !== itemId),
      facts: shop.facts.filter(/** 保留全店及其他项目标签。 */ (fact: ShopFact): boolean => fact.itemId !== itemId),
      photos: shop.photos.filter(/** 保留其他归属的照片。 */ (photo: ShopPhoto): boolean => photo.itemId !== itemId),
    });
    onDismiss();
  }

  return <EditorDrawer title={original ? original.name || (exists ? "编辑项目" : "添加项目") : "全店标签"}
    onDismiss={onDismiss} onApply={apply} dirty={dirty} error={missingName && !item?.name.trim() ? "请填写项目名称。" : error?.message} locked={uploading}
    footer={exists && <button className={styles.subtleDanger} type="button" disabled={uploading}
      onClick={/** 展示移除影响。 */ (): void => setRemoving(true)}><Trash2 size={15} />移除项目</button>}>
    {item && <section className={layout.formBlock}>
      <div className={styles.grid}>
        <label className={styles.field}>项目名称<input ref={nameInput} maxLength={80} value={item.name}
          onChange={/** 更新项目名称。 */ (event: ChangeEvent<HTMLInputElement>): void => patch({ name: event.target.value })} /></label>
        <label className={styles.field}>项目类型<select value={normalizedCatalogItemType(item.type)} onChange={chooseType}>
          {CATALOG_ITEM_TYPE_OPTIONS.map(
            /** 通用展示类型不含旧领域标识。 */
            (option): ReactElement => <option key={option.value} value={option.value}>{option.label}</option>,
          )}
        </select></label>
        <label className={styles.field}>类型显示名称（选填）<input maxLength={24} value={item.typeLabel ?? ""} placeholder="如房型、护理项目"
          onChange={/** 修改类型展示文案。 */ (event: ChangeEvent<HTMLInputElement>): void => patch({ typeLabel: event.target.value || undefined })} /></label>
      </div>
      <label className={styles.field}>对外介绍（选填）
        <textarea rows={3} maxLength={500} value={item.publicDescription ?? ""} placeholder="向顾客介绍这个项目"
          onChange={/** 小禾只读取商家填写的对外介绍。 */ (event: ChangeEvent<HTMLTextAreaElement>): void => patch({ publicDescription: event.target.value })} />
      </label>
      <CatalogPriceFields draft={price} onChange={/** 更新报价时清除上次校验错误。 */ (next): void => {
        setPrice(next);
        setError(undefined);
      }} />
    </section>}
    {item && <ShopPhotoEditor shopId={shop.merchant.id} itemId={item.id} photos={photos} onChange={setPhotos}
      mainPhotoId={item.mainPhotoId} onUploadingChange={onUploadingChange}
      onMainPhotoChange={/** 应用项目时一并合并主图引用和照片。 */ (mainPhotoId: string | null): void => patch({ mainPhotoId })} />}
    {item && <label className={styles.field}>到店评价项目说明（选填）<input maxLength={600} value={item.description}
      onChange={/** 更新项目说明。 */ (event: ChangeEvent<HTMLInputElement>): void => patch({ description: event.target.value })} /></label>}
    <TagFields shop={{ ...shop, facts }} itemId={itemId} invalid={error?.id}
      onChange={/** 编辑后撤销当前标签的错误提示。 */ (next: ShopFact[]): void => { setFacts(next); setError(undefined); }} />
    {removing && <ConfirmDialog title="移除项目" confirmLabel="确认移除" onConfirm={remove}
      onCancel={/** 继续编辑。 */ (): void => setRemoving(false)}>同时移除「{original?.name || "未命名项目"}」的专属标签和照片。保存门店后生效。</ConfirmDialog>}
  </EditorDrawer>;
}

/** 列出本店项目，在单独抽屉内创建和修改。 */
export function EvaluationEditor({ shop, onChange, uploading, onUploadingChange, openItemId, onItemClose }: EditorProps): ReactElement {
  const [selected, setSelected] = useState<CatalogItem | null>(null);
  const [query, setQuery] = useState("");
  const [type, setType] = useState<CatalogItemDisplayType | "all">("all");
  const current = shop.items.find(
    /** 旧草稿校验优先打开定位的项目。 */
    (entry: CatalogItem): boolean => entry.id === openItemId,
  ) ?? selected;
  const toolsVisible = shop.items.length > 6;
  const term = toolsVisible ? query.trim().toLocaleLowerCase() : "";
  const availableTypes = new Set<CatalogItemDisplayType>();
  for (const item of shop.items) availableTypes.add(normalizedCatalogItemType(item.type));
  const activeType = toolsVisible && type !== "all" && availableTypes.has(type) ? type : "all";
  const visible = shop.items.filter(
    /** 搜索与类型筛选共同决定列表。 */
    (entry: CatalogItem): boolean => (activeType === "all" || normalizedCatalogItemType(entry.type) === activeType)
      && entry.name.toLocaleLowerCase().includes(term),
  );
  const typeOptions = CATALOG_ITEM_TYPE_OPTIONS.filter(
    /** 只提供本店已有类型。 */
    (option): boolean => availableTypes.has(option.value),
  );
  const photos = new Map<string, ShopPhoto[]>();
  for (const photo of shop.photos) {
    if (!photo.itemId) continue;
    const group = photos.get(photo.itemId);
    if (group) group.push(photo);
    else photos.set(photo.itemId, [photo]);
  }
  const counts = new Map<string, number>();
  for (const fact of shop.facts) {
    if (fact.itemId && fact.enabled) counts.set(fact.itemId, (counts.get(fact.itemId) ?? 0) + 1);
  }

  /** 新增项目仅创建局部对象，不污染外部门店草稿。 */
  function addItem(): void {
    setSelected({
      id: createAnonymousId(), merchantId: shop.merchant.id, name: "", description: "",
      type: activeType === "all" ? CATALOG_ITEM_TYPE.CUSTOM : activeType,
    });
  }

  /** 关闭当前抽屉并释放整店校验定位。 */
  function close(): void {
    setSelected(null);
    onItemClose?.();
  }

  /** 按可选类型处理筛选，清空时恢复展示全部。 */
  function filter(event: ChangeEvent<HTMLSelectElement>): void {
    for (const option of typeOptions) if (option.value === event.target.value) { setType(option.value); return; }
    setType("all");
  }

  /** 显示顾客可见的主图，只有私有照片的项目沿用类型图标。 */
  function row(entry: CatalogItem): ReactElement {
    const pictures = photos.get(entry.id) ?? [];
    const thumb = selectItemCover(pictures, entry);
    const normalized = normalizedCatalogItemType(entry.type);
    const Icon = ITEM_ICONS[normalized];
    const name = entry.name || "未命名项目";
    const quote = entry.price && priceText(entry.price);
    return <tr key={entry.id}>
      <th scope="row"><div className={layout.identity}>{thumb
        ? <span className={layout.itemThumb}><CoverFrame alt="" loading="lazy" view={thumb.coverView}
            src={shopPhotoUrl(shop.merchant.id, thumb.id, true, true)} /></span>
        : <span className={layout.thumb} data-kind={normalized}><Icon size={19} /></span>}
      <span><strong>{name}</strong>{quote && <small className={layout.price}>{quote}</small>}</span></div></th>
      <td><span className={layout.pill}>{catalogItemTypeLabel(entry)}</span></td>
      <td data-label="专属标签">{counts.get(entry.id) ?? 0} 个</td><td data-label="照片">{pictures.length} 张</td>
      <td><button type="button" className={layout.textButton} disabled={uploading} aria-label={"管理" + name}
        onClick={/** 打开该项目的临时副本。 */ (): void => setSelected(entry)}>管理</button></td>
    </tr>;
  }

  const addButton = <div className={layout.itemActions}>
    <StoreVision shop={shop} onChange={onChange} disabled={uploading} />
    <button type="button" className="b-button-secondary" disabled={uploading} onClick={addItem}>
      <Plus size={16} />添加项目
    </button>
  </div>;
  return <section className={layout.panel}>
    <header className={layout.panelHead}>
      <h2>本店项目 <span className={layout.count}>({shop.items.length})</span></h2>
      {shop.items.length > 0 && addButton}
    </header>
    {toolsVisible && <div className={layout.toolbar}>
      <label className={layout.search}><Search size={16} /><input aria-label="搜索项目" placeholder="搜索项目" value={query}
        onChange={/** 更新名称筛选。 */ (event: ChangeEvent<HTMLInputElement>): void => setQuery(event.target.value)} /></label>
      {typeOptions.length > 1 && <select className={layout.select} aria-label="按项目类型筛选" value={activeType} onChange={filter}>
        <option value="all">全部类型</option>{typeOptions.map(
          /** 根据现有项目提供筛选类型。 */
          (option): ReactElement => <option key={option.value} value={option.value}>{option.label}</option>,
        )}
      </select>}
    </div>}
    {visible.length ? <table className={layout.table}><thead><tr><th scope="col">项目名称</th><th scope="col">项目类型</th><th scope="col">专属标签</th>
      <th scope="col">项目照片</th><th scope="col">操作</th></tr></thead>
      <tbody>{visible.map(row)}</tbody></table> : <div className={layout.empty}>{shop.items.length ? <p>未找到符合条件的项目</p> : addButton}
      {shop.items.length > 0 && <button type="button" className={layout.textButton}
        onClick={/** 重置全部筛选条件。 */ (): void => { setQuery(""); setType("all"); }}>清除筛选</button>}
    </div>}
    {current && <ScopeDrawer key={current.id} shop={shop} original={current} onChange={onChange} onDismiss={close}
      uploading={uploading} onUploadingChange={onUploadingChange} />}
  </section>;
}
