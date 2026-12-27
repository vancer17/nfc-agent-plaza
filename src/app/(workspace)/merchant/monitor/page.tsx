/** 经营管理 · 门店监控。服务端提供门店范围及隔离后的布局草稿键，不预取画面或机位。 */
import { createHash } from "node:crypto";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { NoStores } from "@/components/merchant-dashboard/store-empty";
import { MonitorHeading } from "@/components/merchant-monitor/monitor-header";
import { MonitorConsole } from "@/components/merchant-monitor/monitor-console";
import { resolveShopScope } from "@/domain/shop-scope";
import { requireWorkspace } from "@/server/auth/page";
import { listOwnedShops } from "@/server/shops/store";
import styles from "@/components/merchant-monitor/monitor-console.module.css";

export const metadata = { title: "门店监控 · AI 超市" };
export const dynamic = "force-dynamic";

type Query = { shop?: string | string[]; scope?: string | string[]; camera?: string | string[]; edit?: string | string[] };

/** 切换范围时销毁原墙，避免旧播放器或换位草稿被带到另一门店。 */
export default async function MonitorPage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const requestHeaders = await headers();
  const { owner } = requireWorkspace(requestHeaders, "/merchant/monitor", query);
  const shops = listOwnedShops(owner).map(({ merchant }) => ({ id: merchant.id, name: merchant.name }));
  const scope = resolveShopScope(query, shops, requestHeaders);
  if (scope.type === "invalid") notFound();
  if (scope.type === "none") return <div className="b-workspace-page">
    <MonitorHeading shops={shops} />
    <NoStores />
  </div>;
  const shopId = scope.type === "single" ? scope.shopId : undefined;
  // 混合墙属于经营者，单店墙还需按门店隔离。浏览器不接收经营者标识。
  const draftKey = "monitor-layout:v1:" + createHash("sha256").update(JSON.stringify([owner, shopId ?? null])).digest("hex");
  const camera = shopId && typeof query.camera === "string" ? query.camera : undefined;
  const edit = shopId && (query.edit === "tree" || query.edit === "analytics") ? query.edit : undefined;
  return <div className={styles.page}>
    <MonitorConsole key={JSON.stringify([draftKey, camera, edit])} draftKey={draftKey} shopId={shopId} shops={shops}
      initialCamera={camera} initialEdit={edit} />
  </div>;
}
