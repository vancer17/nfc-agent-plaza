/** 门店项目抽屉中的报价输入。仅在应用项目时将人民币文本转换为整数分。 */
import type { ChangeEvent, ReactElement } from "react";
import { catalogPriceSchema, type CatalogPrice } from "@/domain/catalog-price";
import styles from "./stores.module.css";

const labels: Record<CatalogPrice["kind"], string> = {
  /** 未提供价格时请顾客询问店员。 */
  none: "暂不标价",
  /** 按单位收取固定费用。 */
  fixed: "固定价",
  /** 仅给出最低费用。 */
  from: "起价",
  /** 同时给出上下限。 */
  range: "区间价",
  /** 需与店员协商。 */
  negotiable: "面议",
  /** 商家明确确认免费。 */
  free: "免费",
};

/** 未完成的金额可包含小数点或暂时留空，不能直接写入项目。 */
interface PriceDraft {
  kind: CatalogPrice["kind"];
  amount: string;
  upper: string;
  unit: string;
}

/** 回填已保存的报价，缺少报价的老项目以暂不标价打开。 */
export function priceDraft(price?: CatalogPrice): PriceDraft {
  return {
    kind: price?.kind ?? "none",
    amount: price && "fen" in price ? String(price.fen / 100) : "",
    upper: price?.kind === "range" ? String(price.maxFen / 100) : "",
    unit: price && "unit" in price ? price.unit : "",
  };
}

/** 按位折算，拒绝科学计数、负数和超过两位的小数，不在保存时擅自舍入。 */
function toFen(input: string): number | undefined {
  const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/u.exec(input.trim());
  if (!match) return;
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

/** 仅提交当前价格方式所需的字段，使用与整店保存相同的报价约束。 */
export function readPrice({ kind, amount, upper, unit }: PriceDraft): CatalogPrice | string {
  if (kind === "none" || kind === "free" || kind === "negotiable") return { kind };
  if (!unit.trim()) return "请填写计价单位。";
  const fen = toFen(amount);
  const maxFen = kind === "range" ? toFen(upper) : undefined;
  if (fen !== undefined && maxFen !== undefined && maxFen < fen) return "最高价不能低于最低价。";
  const check = catalogPriceSchema.safeParse(kind === "range" ? { kind, fen, maxFen, unit } : { kind, fen, unit });
  return check.success ? check.data : "金额应在 0.01 至 100 万元之间，最多两位小数。";
}

/** 抽屉持有报价草稿，切换价格方式不会丢失尚未确认的输入。 */
interface PriceFieldsProps {
  draft: PriceDraft;
  onChange: (draft: PriceDraft) => void;
}

/** 仅允许从报价选项中切换价格方式。 */
function isPriceKind(value: string): value is CatalogPrice["kind"] {
  return Object.hasOwn(labels, value);
}

/** 按报价方式展示金额、上限及计价单位。 */
export function CatalogPriceFields({ draft, onChange }: PriceFieldsProps): ReactElement {
  const { kind } = draft;
  const unit = <label className={styles.field}>计价单位
    <input maxLength={16} value={draft.unit} placeholder="如 本、人、小时"
      onChange={/** 更新商家自定的计价单位。 */ (event: ChangeEvent<HTMLInputElement>): void => onChange({ ...draft, unit: event.target.value })} />
  </label>;
  return <>
    <label className={styles.field}>价格
      <select value={kind} onChange={/** 应用当前选择的报价方式。 */ (event: ChangeEvent<HTMLSelectElement>): void => {
        const value = event.target.value;
        if (isPriceKind(value)) onChange({ ...draft, kind: value });
      }}>
        {Object.entries(labels).map(/** 用稳定的报价标识提交选项。 */ ([id, label]): ReactElement =>
          <option key={id} value={id}>{label}</option>)}
      </select>
    </label>
    {(kind === "fixed" || kind === "from" || kind === "range") && <div className={styles.grid}>
      <label className={styles.field}>{kind === "range" ? "最低价（元）" : "金额（元）"}
        <input inputMode="decimal" value={draft.amount} placeholder="0.00"
          onChange={/** 保留输入过程中暂未完成的金额。 */ (event: ChangeEvent<HTMLInputElement>): void => onChange({ ...draft, amount: event.target.value })} />
      </label>
      {kind === "range" ? <label className={styles.field}>最高价（元）
        <input inputMode="decimal" value={draft.upper} placeholder="0.00"
          onChange={/** 暂存区间上限。 */ (event: ChangeEvent<HTMLInputElement>): void => onChange({ ...draft, upper: event.target.value })} />
      </label> : unit}
    </div>}
    {kind === "range" && unit}
    <p className={styles.hint}>对外介绍和价格会用于顾客咨询。未标价时，小禾会请顾客向店员确认。</p>
  </>;
}
