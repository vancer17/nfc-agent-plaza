/** 经营管理 · 门店监控。服务端只传可管理门店的名称和 ID，不预取画面或机位。 */
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import Link from "next/link";
import { Store } from "lucide-react";
import { MonitorHeading } from "@/components/merchant-monitor/monitor-header";
import { MonitorConsole } from "@/components/merchant-monitor/monitor-console";
import { MERCHANT_ROUTES } from "@/components/merchant-shell/navigation-items";
import { resolveShopScope } from "@/domain/shop-scope";
import { resolveMerchantContext } from "@/server/merchant-context";
import { listOwnedShops } from "@/server/shops/store";
import styles from "@/components/merchant-monitor/monitor-console.module.css";

export const metadata = { title: "门店监控 · AI 超市" };
export const dynamic = "force-dynamic";

type Query = { shop?: string | string[]; scope?: string | string[]; camera?: string | string[]; edit?: string | string[] };

/** 切换范围时销毁原墙，避免旧播放器或换位草稿被带到另一门店。 */
export default async function MonitorPage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const requestHeaders = await headers();
  const { owner } = resolveMerchantContext(requestHeaders);
  const shops = listOwnedShops(owner).map(({ merchant }) => ({ id: merchant.id, name: merchant.name }));
  const scope = resolveShopScope(query, shops, requestHeaders);
  if (scope.type === "invalid") notFound();
  if (scope.type === "none") return <div className="b-workspace-page">
    <MonitorHeading shops={shops} />
    <section className={styles.prompt}>
      <Store size={32} aria-hidden />
      <h2>尚未登记门店</h2>
      <p>登记门店后，已接入的摄像头会自动显示。</p>
      <Link className="b-button-primary" href={MERCHANT_ROUTES.STORES}>前往门店管理</Link>
    </section>
  </div>;
  const shopId = scope.type === "single" ? scope.shopId : undefined;
  const camera = shopId && typeof query.camera === "string" ? query.camera : undefined;
  const edit = shopId && (query.edit === "tree" || query.edit === "analytics") ? query.edit : undefined;
  return <div className={styles.page}>
    <MonitorConsole key={JSON.stringify([shopId, camera, edit])} shopId={shopId} shops={shops}
      initialCamera={camera} initialEdit={edit} />
  </div>;
}
