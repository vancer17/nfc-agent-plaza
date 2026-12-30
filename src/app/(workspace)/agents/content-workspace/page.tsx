/** 商户进入对话创作桌。历史项目、轻量入口与顾客会话仍使用原项目库。 */
import type { ReactElement } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { requireWorkspace } from "@/server/auth/page";
import { listOwnedShops } from "@/server/shops/store";
import { isShopAppOpen } from "@/domain/shops";
import { resolveShopScope } from "@/domain/shop-scope";
import { ProjectLibrary } from "@/components/c1/project-library";
import { CreativeStudio } from "@/components/c1/creative-studio";
import { legacyTapHref, readSource, videoHref, workspace, workspaceContentScope, workspaceLocation, type StudioSearch } from "@/components/c1/navigation";

/** 仅下发已开通应用的本店入口。显式的来源卡失效时禁止切至其他门店自动选片。 */
export default async function ContentWorkspacePage({searchParams}: {
  searchParams: Promise<StudioSearch & { session?: string | string[] }>;
}): Promise<ReactElement> {
  const query = await searchParams;
  const source = readSource(query);
  const legacy = legacyTapHref(source);
  if (legacy) redirect(legacy);
  const fromA2 = source.from === "workspace-a2";
  const requestHeaders = await headers();
  const context = workspaceContentScope(source) === "merchant" ? requireWorkspace(requestHeaders, workspace, query) : null;
  if (!context || source.view === "library" || (source.card && !fromA2 && source.view !== "studio")) {
    return <ProjectLibrary key={source.card ?? ""} location={workspaceLocation(source)} fromA2={fromA2}/>;
  }
  const shops = listOwnedShops(context.owner)
    .filter(/** 只展示本账号可进行创作的门店。 */ shop => isShopAppOpen(shop, "a2") && shop.cards.length > 0)
    .map(/** 同店点位共享素材，来自出片的卡号用于返回。 */ shop => ({
      id: shop.merchant.id, name: shop.merchant.name,
      cardId: (shop.cards.find(/** 优先沿用已核验的入口。 */ card => card.cardId === source.card) ?? shop.cards[0]).cardId,
    }));
  const scope = resolveShopScope({shop: source.card ? undefined : source.shop}, shops, requestHeaders);
  const card = source.card ?? (scope.type === "single"
    ? shops.find(/** 使用商户上次选择的经营范围。 */ shop => shop.id === scope.shopId)?.cardId
    : scope.type === "all" ? shops[0]?.cardId : undefined);
  const sessionId = typeof query.session === "string" ? query.session : undefined;
  const back = fromA2 && card ? videoHref("workspace", card, source.job ?? source.returnJob, undefined, source.shop, "merchant") : undefined;
  return <CreativeStudio key={JSON.stringify([context.userId, card, sessionId, source.job])}
    shops={shops} cardId={card} sessionId={sessionId} jobId={fromA2 ? source.job : undefined} back={back}/>;
}
