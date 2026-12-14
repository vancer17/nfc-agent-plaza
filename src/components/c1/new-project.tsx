/** 从点位的当前授权素材新建工程，两种入口统一使用同一个编辑器。 */
import Link from "next/link";
import { ContentScopeProvider } from "@/components/a2/content-scope";
import { locationScope } from "./navigation";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { StudioCollection } from "@/components/a2/studio-collection";
import { libraryHref, type StudioLocation } from "./navigation";
import { isShopAppOpen } from "@/domain/shops";
import { getShopByCard } from "@/server/shops/store";
import ui from "./workspace.module.css";

export function NewProject({location, card, collection, fromA2}: {
  location: StudioLocation; card: string; collection: boolean; fromA2: boolean;
}) {
  const shop = getShopByCard(card);
  const point = shop?.cards.find(p => p.cardId === card);
  if (!shop || !point) notFound();
  if (!isShopAppOpen(shop, "a2")) { if (location.surface === "tap") return null; notFound(); }
  const Heading = location.surface === "tap" ? "h2" : "h1";
  return <div className={ui.newWrap}>
    <Link className={ui.back} href={libraryHref(location, fromA2)}><ArrowLeft size={15}/>{location.surface === "tap" ? "返回我的剪辑" : "返回项目库"}</Link>
    <div className={ui.newIntro}><Heading>{collection ? "样片与素材" : "新建剪辑项目"}</Heading><span>{shop.merchant.name}{point.pointType !== "online" ? " · " + point.pointLabel : ""}</span></div>
    <ContentScopeProvider key={locationScope(location)} scope={locationScope(location)}><StudioCollection key={point.cardId + "/" + collection} cardId={point.cardId} merchantName={shop.merchant.name}
      samplePack={shop.a2SamplePack} startBlank={!collection} location={location} fromA2={fromA2}/></ContentScopeProvider>
  </div>;
}
