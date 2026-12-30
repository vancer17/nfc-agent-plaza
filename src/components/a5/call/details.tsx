/** 小禾的门店资料、意向和出示页。所有入口使用当前会话返回的已发布投影与报价。 */
import { useEffect, useRef, useState, type ReactElement } from "react";
import { ArrowRight, Check, ChevronRight, Minus, Plus, Search, X } from "lucide-react";
import Image from "next/image";
import { fenText, priceText } from "@/domain/catalog-price";
import type { A5Item, A5Reply, A5Store } from "@/domain/a5/types";
import type { Conversation, View } from "./conversation";
import css from "./details.module.css";

/** 页面只在相应资料可用时请求项目、选择或需求摘要。 */
export type Sheet = "store" | "choices" | "summary";
interface Props {
  view: View;
  store: A5Store;
  session: Conversation;
  active: Sheet;
  select: (sheet: Sheet | null) => void;
}

/** 摘要仅引用本店当前有效的项目，未知费用与固定金额分列。 */
function Total({ result }: { result?: A5Reply }): ReactElement | null {
  if (!result?.selection.length) return null;
  const { knownFen, pendingIds } = result.estimate;
  return (
    <div className={css.total}>
      <span>已选 {result.selection.length} 项</span>
      {knownFen !== null && <strong>{pendingIds.length ? "已知费用 " : "预计 "}{fenText(knownFen)}</strong>}
      {pendingIds.length > 0 && knownFen !== null && <small>其余 {pendingIds.length} 项需向店员确认，未计入以上金额。</small>}
    </div>
  );
}

/** 同一张卡片在门店介绍、顾客选择和出示页之间切换，出示时不可编辑。 */
function Project({ item, quantity, editable, busy, set, focused, summary }: {
  item: A5Item; quantity: number; editable: boolean; busy: boolean;
  set: (count: number) => void; focused: boolean; summary: boolean;
}): ReactElement {
  const price = priceText(item.price);
  return (
    <article data-focus={focused} className={css.project}>
      {item.imageUrl && !summary && (
        <Image unoptimized width={68} height={68} src={item.imageUrl} alt="" className={css.image} />
      )}
      <div className={css.description}>
        <h4>{item.name}</h4>
        <div className={css.line}>
          <span>{item.typeLabel}</span>
          {price && <strong>{price}</strong>}
        </div>
        {!summary && item.detail && <p>{item.detail}</p>}
      </div>
      {editable ? (
        <div className={css.counter}>
          {quantity > 0 && <>
            <button disabled={busy} aria-label={"减少" + item.name} onClick={() => set(quantity - 1)}><Minus size={17}/></button>
            <span>{quantity}</span>
          </>}
          <button disabled={busy || quantity >= 99} aria-label={"添加" + item.name} onClick={() => set(quantity + 1)}><Plus size={17}/></button>
        </div>
      ) : quantity > 0 && <strong>× {quantity}</strong>}
    </article>
  );
}

/** 没有项目的门店依旧能够只凭公开资料或问答完成接待。 */
function Information({ store }: {store: A5Store}): ReactElement {
  return (
    <div className={css.info}>
      {store.pointDetail && <div><h4>{store.pointLabel}</h4><p>{store.pointDetail}</p></div>}
      {store.introduction && <p>{store.introduction}</p>}
      {store.address && <p><strong>地址</strong>{store.address}</p>}
      {store.hours && <p><strong>营业时间</strong>{store.hours}</p>}
      {store.guidance && <div><h4>到店指引</h4><p>{store.guidance}</p></div>}
      {store.faqs.map(/** 门店公开的问答在对话服务不可用时也可以查看。 */ (faq, index) => (
        <details key={index}>
          <summary>{faq.question}<ChevronRight size={16}/></summary>
          <p>{faq.answer}</p>
        </details>
      ))}
    </div>
  );
}

/** 在通话区域内展开可关闭的底部面板，不接管外层工作台的导航。 */
export function Details({ active, store, view, select, session }: Props): ReactElement {
  const dialog = useRef<HTMLElement>(null);
  const [query, setQuery] = useState("");
  const ended = view.stage === "ended";
  const summary = active === "summary";
  const browsing = active === "store";
  const { result } = view;
  const picked = new Map(result?.selection.map(choice => [choice.id, choice.quantity]));
  const focused = new Set(result?.itemIds);
  const busy = view.phase === "updating";
  const editable = !ended && !summary && store.allowSelection && !view.offline;
  const matching = query.trim().toLocaleLowerCase();
  const items = store.items.filter(/** 搜索范围仅限本次接待的可见信息。 */ item => {
    if (!browsing) return picked.has(item.id);
    return !matching || [item.name, item.typeLabel, item.detail].some(value => value.toLocaleLowerCase().includes(matching));
  });
  if (browsing) items.sort((a, b) => Number(focused.has(b.id)) - Number(focused.has(a.id)));

  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }, []);

  /** 先向服务端申请核对意向，再切换为顾客出示视图。 */
  async function present(): Promise<void> {
    if (busy || view.offline) return;
    if (ended || result?.summary) return select("summary");
    await session.send({ kind: "summary" });
    if (session.read().result?.summary) select("summary");
  }
  return (
    <div className={css.backdrop} onClick={() => select(null)}>
      <section ref={dialog} tabIndex={-1} role="dialog" aria-labelledby="a5-sheet-title"
        className={css.sheet} data-summary={summary} onClick={event => event.stopPropagation()}
        onKeyDown={event => { if (event.key === "Escape") select(null); }}>
        <header>
          <h3 id="a5-sheet-title">{browsing ? "门店资料" : summary ? "给店员看" : "我的选择"}</h3>
          <button aria-label="关闭面板" onClick={() => select(null)}><X size={19}/></button>
        </header>
        <div className={css.body}>
          <h3>{store.name}</h3>
          {summary && <>
            <p className={css.disclaimer}>仅供到店沟通，未下单或预约。</p>
            {result?.summary && <p className={css.summary}>{result.summary}</p>}
          </>}
          {browsing && <Information store={store}/>}
          {browsing && store.items.length > 0 && <h4>本店项目</h4>}
          {browsing && store.items.length > 6 && (
            <label className={css.search}>
              <Search size={17}/>
              <input aria-label="搜索本店项目" placeholder="搜索本店项目" value={query} onChange={event => setQuery(event.target.value)} />
            </label>
          )}
          {items.map(item => (
            <Project key={item.id} item={item} quantity={picked.get(item.id) ?? 0} editable={editable}
              summary={summary} focused={browsing && focused.has(item.id)} busy={busy}
              set={quantity => void session.send({ kind: "set", id: item.id, quantity })}/>
          ))}
          {matching && !items.length && <p>没有找到匹配的项目。</p>}
          {!browsing && !summary && picked.size === 0 && <p>还没有选择项目。</p>}
          {!browsing && <Total result={result} />}
          {view.offline && <p className={css.disclaimer}>暂时无法核实最新资料，请向店员确认。</p>}
          {!!view.notice && !view.offline && <p role="alert">{view.notice}</p>}
        </div>
        {!summary && (
          <footer>
            {browsing && picked.size > 0 &&
              <button onClick={() => select("choices")}><Check size={18}/>已选 {picked.size} 项</button>}
            {!browsing && !ended && <button onClick={() => select("store")}>查看本店项目</button>}
            {(picked.size > 0 || result?.summary || (!ended && view.lines.length > 1)) &&
              <button className={css.primary} disabled={busy || view.offline} onClick={() => void present()}>
                给店员看<ArrowRight size={17}/>
              </button>}
          </footer>
        )}
      </section>
    </div>
  );
}
