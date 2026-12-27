"use client";
import { useId } from "react";
import { useRouter } from "next/navigation";
import styles from "./dashboard.module.css";

interface ScopeProps {
  action: string;
  shops: readonly { id: string; name: string }[];
  selected?: string;
  feedbackType?: string;
}

/** 切换只带入明确支持的筛选，避免把会话、机位、草稿传给另一家店。 */
export function ShopScopeSelect({ action, shops, selected = "", feedbackType }: ScopeProps) {
  const router = useRouter();
  const id = useId();
  if (!shops.length) return null;
  function change(shop: string) {
    const query = new URLSearchParams(shop ? { shop } : { scope: "all" });
    if (feedbackType) query.set("type", feedbackType);
    router.push(action + "?" + query.toString());
  }
  return <form className={styles.scope} action={action} onSubmit={event => {
    event.preventDefault();
    change(String(new FormData(event.currentTarget).get("shop") ?? ""));
  }}>
    <label htmlFor={id}>门店范围</label>
    <select id={id} name="shop" value={selected} onChange={event => change(event.currentTarget.value)}>
      <option value="">所有门店</option>
      {shops.map(shop => <option key={shop.id} value={shop.id}>{shop.name}</option>)}
    </select>
  </form>;
}
