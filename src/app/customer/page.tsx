/** 到店顾客的局域网首页。直接访问走门店入口，实体卡仍由原有的点位链接识别来源。 */
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import type { ReactElement } from "react";
import { Bot, ChevronRight, Store } from "lucide-react";
import { listOpenStorefronts } from "@/server/shops/customer-landing";
import styles from "./entry.module.css";

/** 门店发布或暂停后必须按最新状态选择入口。 */
export const dynamic = "force-dynamic";

/** 顾客入口不继承工作台的标题或描述。 */
export const metadata: Metadata = {
  title: "欢迎到店 · AI 超市",
  description: "查看门店信息和到店服务。",
  robots: { index: false, follow: false },
};

/** 单店直接进入。多店用普通链接选店，避免预取其他门店时产生线上入口。 */
export default function CustomerEntryPage(): ReactElement {
  const shops = listOpenStorefronts();
  if (shops.length === 1) redirect("/s/" + encodeURIComponent(shops[0].id));
  return <main className={styles.page}>
    <section className={styles.panel} aria-labelledby="entry-title">
      <div className={styles.brand}><Bot size={21} aria-hidden/>AI 超市</div>
      {shops.length ? <>
        <h1 id="entry-title">选择门店</h1>
        <ul className={styles.list}>
          {shops.map(/** 每家门店只提供一个可点击的整行入口。 */ ({ id, name, address }): ReactElement =>
            <li key={id}>
              <a href={"/s/" + encodeURIComponent(id)}>
                <span className={styles.icon}><Store size={22} aria-hidden/></span>
                <span className={styles.details}>
                  <strong>{name}</strong>
                  {address && <span>{address}</span>}
                </span>
                <ChevronRight size={20} aria-hidden/>
              </a>
            </li>,
          )}
        </ul>
      </> : <>
        <h1 id="entry-title">门店暂未开放</h1>
        <p>请稍后再试，或联系店员了解开放时间。</p>
      </>}
    </section>
  </main>;
}
