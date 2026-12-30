/**
 * B 端 AI 超市首页。
 *
 * 解析可分享的筛选参数并渲染 Agent 广场。业务交互全部由客户端
 * AgentMarketplace 承担，页面本身不读取 Demo Store。
 */
import { factoryConfigured } from "@/config/factory-baserow";
import { headers } from "next/headers";
import { getSessionInfo } from "@/server/merchant-context";
import { listPublicShops } from "@/server/shops/store";
import type { ShopApp } from "@/domain/shops";
import { AgentMarketplace } from "@/components/agent-market/agent-marketplace";
import { TopNavigation } from "@/components/merchant-shell/top-navigation";

/** 首页查询参数。 */
interface HomePageProps {
  /** Next.js 提供的异步查询参数。 */
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** 将可能的数组查询参数收敛为一个字符串。 */
function getSingleParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

/** 仅把开放门店可见的搜索词交付给广场，不传递私有配置。 */
function publicSearchTerms(app: ShopApp): string[] {
  return Array.from(new Set(listPublicShops(app).flatMap(({ merchant, cards }) =>
    [merchant.name, merchant.categoryLabel, ...cards.map(point => point.pointLabel)])));
}

/** 渲染 B 端 Agent 广场。 */
export default async function HomePage({ searchParams }: HomePageProps) {
  const params = await searchParams;
  const { user } = getSessionInfo(await headers());
  return (
    <main className="b-site">
      <TopNavigation user={user} />
      <AgentMarketplace guest={!user} factory={!!user && factoryConfigured()}
        scenarioTerms={{ a1: publicSearchTerms("a1"), a2: publicSearchTerms("a2"), a3: publicSearchTerms("a3"), a5: publicSearchTerms("a5") }}
        initialFilters={{
          query: getSingleParam(params.q),
        }}
      />
    </main>
  );
}
