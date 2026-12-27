/** 经营页门店范围切换。离开检查由存在本地草稿的工作台提供。 */
"use client";
import { useId } from "react";
import { useRouter } from "next/navigation";
import styles from "./dashboard.module.css";

/** 选择器仅接收有权访问的门店；切换前可由当前页面拦截。 */
interface ScopeProps {
  action: string;
  shops: readonly { id: string; name: string }[];
  selected?: string;
  feedbackType?: string;
  confirmLeave?: () => boolean;
}

/** 切换只带入明确支持的筛选，避免把会话、机位、草稿传给另一家店。 */
export function ShopScopeSelect({ action, shops, selected = "", feedbackType, confirmLeave }: ScopeProps) {
  const router = useRouter();
  const id = useId();
  if (!shops.length) return null;
  /** 离开检查通过后才更新地址，取消时受控选择器保持原门店。 */
  function change(shop: string): void {
    if (shop === selected || (confirmLeave && !confirmLeave())) return;
    const query = new URLSearchParams(shop ? { shop } : { scope: "all" });
    if (feedbackType) query.set("type", feedbackType);
    router.push(action + "?" + query.toString());
  }
  return <form className={styles.scope} action={action} onSubmit={/** 表单提交和直接选择共用保护。 */ event => {
    event.preventDefault();
    change(String(new FormData(event.currentTarget).get("shop") ?? ""));
  }}>
    <label htmlFor={id}>门店范围</label>
    <select id={id} name="shop" value={selected} onChange={/** 导航到新范围。 */ event => change(event.currentTarget.value)}>
      <option value="">所有门店</option>
      {shops.map(/** 商户可管理的门店。 */ shop => <option key={shop.id} value={shop.id}>{shop.name}</option>)}
    </select>
  </form>;
}
