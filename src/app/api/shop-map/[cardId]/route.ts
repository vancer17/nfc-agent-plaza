/** 顾客通过已开放的入口卡读取本店已保存标注的底图展示数据。 */
import { pinToWgs84, type StorefrontMapDisplay } from "@/domain/shop-map";
import { getServerRuntimeConfig } from "@/config/runtime";
import { getStorefrontBaiduPoint } from "@/server/shops/baidu-coordinate";
import { ShopError, shopEndpoint } from "@/server/shops/http";
import { getShopByCard } from "@/server/shops/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(_request: Request, context: { params: Promise<{ cardId: string }> }): Promise<Response> {
  return shopEndpoint(async () => {
    const { cardId } = await context.params;
    const shop = getShopByCard(cardId);
    const pin = shop?.merchant.mapPin;
    if (!shop || shop.status !== "active" || !pin) throw new ShopError(404, "没有可展示的门店地图。");

    let map: StorefrontMapDisplay;
    if (pin.source === "baidu") {
      const browserAk = getServerRuntimeConfig().maps.baiduBrowserAk;
      if (!browserAk) throw new ShopError(503, "门店地图暂时不可用，请稍后重试。");
      const point = await getStorefrontBaiduPoint(pin);
      map = { provider: "baidu", crs: "bd09ll", ...point, browserAk };
    } else {
      map = { provider: "osm", crs: "wgs84", ...pinToWgs84(pin) };
    }
    return Response.json({ map });
  });
}
