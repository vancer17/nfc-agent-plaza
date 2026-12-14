/** 仅为明确指向当前门店的首轮地理问题提供定位依据。调查哪些业态和路线仍由 Agent 按问题决定。 */
export function asksAboutShopLocation(message: string, shopName: string): boolean {
  const text = message.normalize("NFKC").replace(/\s+/gu, "");
  const name = shopName.normalize("NFKC").replace(/\s+/gu, "");
  const clauses = (name ? text.replaceAll(name, "本店") : text).split(/[，,。！？!?；;\n]/u);
  const ownShop = /(?:本店|本门店|这家(?:门店|店铺|店面|店)|(?:我|我们|咱|咱们)(?:自己)?(?:的|家|这家)?(?:门店|店铺|店面|店))的?(?:地理位置|地段|地址|店址|选址|位置|商圈|交通条件|可达性|周边(?:环境|交通|配套|竞品|商家|客源)?|附近(?:交通|商家|地铁|公交|小区|写字楼)|(?:步行|来店|到店)路线)/u;
  const genericShop = /^(?:请|帮我|能否|帮忙|分析|评估|诊断|看看|核对|判断|一下)*(?:门店|店铺)的?(?:地址|位置|选址|地段|商圈|可达性|周边环境|步行路线|来店路线)/u;
  const route = /(?:怎么|如何|怎样)(?:走|步行|乘车|坐车)?(?:到|去|来)(?:我(?:们|这家|家|的)?店|本店|门店)|(?:到|来|去)(?:我(?:们|这家|家|的)?店|本店|门店)(?:的?(?:步行)?路线|怎么走|好走吗|.{0,6}(?:走多久|要多久|多远|几分钟))/u;
  return clauses.some(clause => {
    if (/(?:别|不要|不必|无需|不用|先不)(?:查|核对|分析|评估|考虑|看|调查|定位|标注|搜索|地图)|(?:地址|店址|位置)(?:先)?(?:不看|不查|不必核对)/u.test(clause)) return false;
    return ownShop.test(clause) || genericShop.test(clause) || route.test(clause);
  });
}
