/** 按经营者自己的门店切换当前页面范围，选择结果可通过地址恢复。 */
"use client";

import Form from "next/form";
import styles from "./dashboard.module.css";

interface ShopFilterProps {
  action: string;
  shops: { id: string; name: string }[];
  selected?: string;
  feedbackType?: string;
}

/** 原生选择器负责键盘操作，选择门店时保留本页的反馈类型。 */
export function ShopFilter({ action, shops, selected = "", feedbackType }: ShopFilterProps) {
  return <Form className={styles.scope} action={action}>
    <label htmlFor="shop-filter">门店范围</label>
    <select id="shop-filter" name="shop" key={selected} defaultValue={selected}
      onChange={event => event.currentTarget.form?.requestSubmit()}>
      <option value="">全部门店</option>
      {shops.map(shop => <option key={shop.id} value={shop.id}>{shop.name}</option>)}
    </select>
    {feedbackType && <input type="hidden" name="type" value={feedbackType} />}
    <noscript><button className="b-button-secondary" type="submit">查看</button></noscript>
  </Form>;
}
