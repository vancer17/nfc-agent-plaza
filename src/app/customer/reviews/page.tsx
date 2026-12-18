/** 顾客旧评价目录和书签，不读取工作台身份或经营端草稿。 */
import type { JSX } from "react";
import { notFound, redirect } from "next/navigation";
import { ShopAppDirectory } from "@/components/shops/app-directory";
import { isShopAppOpen } from "@/domain/shops";
import { getShopByCard, listPublicShops } from "@/server/shops/store";

export const dynamic = "force-dynamic";
export const metadata = { title: "到店评价 · AI 超市" };

/** 公开点位继续在顾客页面完成评价，目录只展示当前已开放的门店。 */
export default async function CustomerReviews({
  searchParams,
}: { searchParams: Promise<{ card?: string | string[] }> }): Promise<JSX.Element> {
  const { card } = await searchParams;
  if (card !== undefined) {
    if (typeof card !== "string") notFound();
    const store = getShopByCard(card);
    if (!store || !isShopAppOpen(store, "a1")) notFound();
    redirect("/t/" + encodeURIComponent(card.toUpperCase()) + "/experience");
  }
  return <main className="b-site"><div className="b-workspace-content">
    <ShopAppDirectory app="a1" shops={listPublicShops("a1")} />
  </div></main>;
}
