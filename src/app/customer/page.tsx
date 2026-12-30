/** 到店顾客的局域网首页。仅导航到现有顾客页面，实际访问在对应门店或点位页面记录。 */
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import type { ReactElement } from "react";
import { ArrowRight, Bot, Nfc, ScanLine, Store } from "lucide-react";
import { NfcCardSchema } from "@/domain/a1/schema";
import { customerLanding } from "@/server/shops/customer-landing";
import { getShopByCard } from "@/server/shops/store";
import styles from "./entry.module.css";

/** 门店发布或暂停后必须按最新状态选择入口。 */
export const dynamic = "force-dynamic";

/** 顾客入口不继承工作台的标题或描述。 */
export const metadata: Metadata = {
  title: "欢迎到店 · AI 超市",
  description: "使用门店的二维码、NFC 卡或点位码进入门店主页。",
  robots: { index: false, follow: false },
};

/** 表单提交的点位码。重复参数按无效输入处理。 */
interface EntryProps {
  searchParams: Promise<{ point?: string | string[] }>;
}

/** 优先保留顾客指定的点位。无指定点位且仅一家门店开放时才自动进入门店主页。 */
export default async function CustomerEntryPage({ searchParams }: EntryProps): Promise<ReactElement> {
  const { point } = await searchParams;
  const landing = customerLanding();
  if (point === undefined && landing.kind === "single") {
    redirect("/s/" + encodeURIComponent(landing.storeId));
  }
  const open = landing.kind !== "empty";
  if (open && typeof point === "string") {
    const code = NfcCardSchema.shape.cardId.safeParse(point.trim().toUpperCase());
    if (code.success && getShopByCard(code.data)?.status === "active") {
      redirect("/t/" + code.data);
    }
  }
  const invalid = point !== undefined;
  return <main className={styles.page}>
    <section className={styles.panel} aria-labelledby="entry-title">
      <div className={styles.brand}><Bot size={21} aria-hidden/>AI 超市</div>
      <div className={styles.icon}><Store size={36} strokeWidth={1.65} aria-hidden/></div>
      <h1 id="entry-title">{open ? "欢迎到店" : "门店暂未开放"}</h1>
      {open ? <>
        <p>请使用店内提供的点位码进入门店主页。</p>
        <form method="get" className={styles.form}>
          <label htmlFor="entry-point">点位码</label>
          <input id="entry-point" name="point" type="text" placeholder="6 位字母或数字"
            required pattern="[A-Za-z0-9]{6}" title="请输入 6 位英文字母或数字"
            autoCapitalize="characters" autoComplete="off" spellCheck={false} enterKeyHint="go"
            aria-invalid={invalid} aria-describedby={invalid ? "entry-error" : undefined}/>
          {invalid && <p id="entry-error" role="alert">点位码无效或已停用，请核对后重试。</p>}
          <button type="submit">进入门店<ArrowRight size={18} aria-hidden/></button>
        </form>
        <div className={styles.other}>
          <p><ScanLine size={19} aria-hidden/>用手机扫描店内二维码</p>
          <p><Nfc size={19} aria-hidden/>或将手机靠近店内的 NFC 卡</p>
        </div>
      </> : <p>请稍后再试，或联系店员了解开放时间。</p>}
    </section>
  </main>;
}
