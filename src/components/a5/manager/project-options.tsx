/** 小禾的项目授权与报价编辑。输入时保留金额的字符串状态，应用时按分校验。 */
import { useState, type ReactElement } from "react";
import { ChevronRight, Search } from "lucide-react";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import { priceText } from "@/domain/a5/pricing";
import { profileSchema, type A5Price, type A5Profile } from "@/domain/a5/types";
import field from "@/components/shops/stores.module.css";
import styles from "./manager.module.css";

/** 经营者可选择的现有门店项目。 */
export type ItemOption = { id: string; name: string; typeLabel: string };
type Item = A5Profile["items"][number];
const prices: Record<A5Price["kind"], string> = {
  /** 未提供费用。 */
  none: "不提供价格",
  /** 仅明确免费时使用。 */
  free: "免费",
  /** 实际情况需店员确认。 */
  negotiable: "面议",
  /** 精确计价。 */
  fixed: "固定价",
  /** 最低价格。 */
  from: "起价",
  /** 最低至最高。 */
  range: "价格区间",
};

/** 下拉列表只接受当前支持的报价类型。 */
function isPriceKind(value: string): value is A5Price["kind"] {
  return Object.hasOwn(prices, value);
}

/** 拒绝额外小数、负数和科学记数法，范围由领域约束统一校验。 */
function cents(value: string): number {
  return /^\d{1,7}(?:\.\d{1,2})?$/.test(value.trim()) ? Math.round(Number(value) * 100) : 0;
}

/** 编辑独立报价时不影响上次已应用的项目。 */
function ProjectDrawer({ option, initial, dismiss, onApply }: {
  option: ItemOption; initial?: Item; dismiss: () => void; onApply: (item?: Item) => void;
}): ReactElement {
  const price = initial?.price;
  const [detail, setDetail] = useState(initial?.detail ?? "");
  const [kind, setKind] = useState<A5Price["kind"]>(price?.kind ?? "none");
  const [amount, setAmount] = useState(price && "fen" in price ? String(price.fen / 100) : "");
  const [upper, setUpper] = useState(price?.kind === "range" ? String(price.maxFen / 100) : "");
  const [unit, setUnit] = useState(price && "unit" in price ? price.unit : "");
  const [error, setError] = useState("");
  const priced = kind === "fixed" || kind === "from" || kind === "range";

  /** 折算为整数分后，按服务端同一项目契约提交表单草稿。 */
  function apply(): void {
    const value = kind === "range" ? { kind, fen: cents(amount), maxFen: cents(upper), unit }
      : priced ? { kind, fen: cents(amount), unit } : { kind };
    const check = profileSchema.shape.items.element.safeParse({ id: option.id, detail, price: value });
    if (!check.success) {
      setError(!unit.trim() ? "请填写计价单位。" : "金额应在 0.01 至 100 万元之间，最多两位小数，最高价不能低于最低价。");
      return;
    }
    onApply(check.data);
  }

  return <EditorDrawer title={option.name} onDismiss={dismiss} onApply={apply}
    dirty error={error} applyLabel={initial ? "应用到草稿" : "加入接待草稿"}
    footer={initial && <button className={field.subtleDanger} type="button"
      onClick={/** 只取消店长授权，保留门店原始项目。 */ () => onApply()}>移出接待</button>}>
    <p className={field.hint}>授权后，小禾可展示项目名称、类型与已公开的主图。</p>
    <label className={field.field}>项目说明
      <textarea rows={4} maxLength={500} value={detail} placeholder="选填，可介绍规格、时长或适用范围"
        onChange={/** 控制本项目的专属说明。 */ event => setDetail(event.target.value)} />
    </label>
    <label className={field.field}>报价方式
      <select value={kind} onChange={/** 从有限的价格类型中解析选择。 */ event => {
        const value = event.target.value;
        if (isPriceKind(value)) { setKind(value); setError(""); }
      }}>
        {Object.entries(prices).map(/** 所有报价类型均允许经营者明确选择。 */ ([id, name]) =>
          <option key={id} value={id}>{name}</option>)}
      </select>
    </label>
    {priced && <>
      <div className={field.grid}>
        <label className={field.field}>{kind === "range" ? "最低价（元）" : "金额（元）"}
          <input inputMode="decimal" value={amount} placeholder="0.00" maxLength={10}
            onChange={/** 不在输入过程中提前舍入。 */ event => setAmount(event.target.value)} />
        </label>
        {kind === "range" && <label className={field.field}>最高价（元）
          <input inputMode="decimal" value={upper} placeholder="0.00" maxLength={10}
            onChange={/** 保持最高金额的临时输入。 */ event => setUpper(event.target.value)} />
        </label>}
        <label className={field.field}>计价单位
          <input value={unit} maxLength={16} placeholder="例如 次、件、小时"
            onChange={/** 由门店提供计价口径。 */ event => setUnit(event.target.value)} />
        </label>
      </div>
      <p className={field.hint}>只有固定价会参与金额试算。起价和区间仅供说明。</p>
    </>}
  </EditorDrawer>;
}

/** 按名称或自定义类型搜索、勾选、修改与取消项目授权。 */
export function ProjectOptions({ options, items, onChange }: {
  options: ItemOption[]; items: Item[]; onChange: (next: Item[]) => void;
}): ReactElement {
  const [query, setQuery] = useState("");
  const [current, setCurrent] = useState<ItemOption>();
  const lookup = new Map(items.map(/** 以稳定标识关联当前草稿。 */ item => [item.id, item]));
  const filtered = options.filter(/** 只在当前经营者的本店项目中筛选。 */ item =>
    (item.name + item.typeLabel).toLowerCase().includes(query.trim().toLowerCase()));

  /** 以原顺序保存授权，同一项目编辑后保持唯一。 */
  function edit(id: string, item?: Item): void {
    const next = items.filter(/** 在原有授权中移除已选行。 */ row => row.id !== id);
    if (item) {
      const index = items.findIndex(/** 保留编辑前的位置。 */ row => row.id === id);
      next.splice(index < 0 ? next.length : index, 0, item);
    }
    onChange(next);
    setCurrent(undefined);
  }

  return <>
    {options.length > 8 && <label className={styles.search}>
      <Search size={16} aria-hidden="true" />
      <input aria-label="搜索本店项目" value={query} placeholder="搜索项目或类型"
        onChange={/** 仅过滤显示，不丢弃隐藏行的修改。 */ event => setQuery(event.target.value)} />
    </label>}
    <div className={styles.rows}>
      {filtered.map(/** 勾选即可公开项目，价格与说明为选填。 */ option => {
        const selected = lookup.get(option.id);
        return <div className={styles.row} key={option.id}>
          <label className={styles.check}>
            <input type="checkbox" checked={!!selected} aria-label={"接待项目 · " + option.name}
              onChange={/** 首次授权默认不提供报价。 */ event =>
                edit(option.id, event.target.checked ? { id: option.id, detail: "", price: { kind: "none" } } : undefined)} />
            <span>{option.name}<small>{option.typeLabel}</small></span>
          </label>
          <button type="button" className={field.textAction} aria-haspopup="dialog" aria-label={"编辑说明与价格 · " + option.name}
            onClick={/** 进入字段抽屉。 */ () => setCurrent(option)}>
            {selected ? priceText(selected.price) || prices.none : "说明与价格"}<ChevronRight size={15} aria-hidden="true" />
          </button>
        </div>;
      })}
      {options.length > 0 && !filtered.length && <p className={styles.note}>没有找到相关项目。</p>}
    </div>
    {current && <ProjectDrawer option={current} initial={lookup.get(current.id)}
      dismiss={/** 放弃局部编辑。 */ () => setCurrent(undefined)}
      onApply={/** 使用打开时的项目 ID 回写。 */ item => edit(current.id, item)} />}
  </>;
}
