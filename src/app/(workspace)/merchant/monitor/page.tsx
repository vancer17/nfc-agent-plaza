/** 经营管理 · NVR 式门店监控。服务端只传可管理门店的名称和 ID，不预取画面或机位。 */
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import Link from "next/link";
import { Cctv, Store } from "lucide-react";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { ShopFilter } from "@/components/merchant-dashboard/shop-filter";
import { MonitorConsole } from "@/components/merchant-monitor/monitor-console";
import { MERCHANT_ROUTES } from "@/components/merchant-shell/navigation-items";
import { resolveMerchantContext } from "@/server/merchant-context";
import { listOwnedShops } from "@/server/shops/store";
import styles from "@/components/merchant-monitor/monitor-console.module.css";

export const metadata = { title: "门店监控 · AI 超市" };
export const dynamic = "force-dynamic";

/** 单店才建立预览连接，切换门店时销毁旧的界面和媒体会话。 */
export default async function MonitorPage({ searchParams }: { searchParams: Promise<{ shop?: string | string[] }> }) {
  const { shop } = await searchParams;
  const { owner } = resolveMerchantContext(await headers());
  const shops = listOwnedShops(owner).map(({ merchant }) => ({ id: merchant.id, name: merchant.name }));
  if (Array.isArray(shop) || (shop && !shops.some(s => s.id === shop))) notFound();
  return <div className="b-workspace-page">
    <MerchantPageHeader title="门店监控">
      {shops.length > 0 && <ShopFilter action={MERCHANT_ROUTES.MONITOR} shops={shops} selected={shop} />}
    </MerchantPageHeader>
    {shop ? <MonitorConsole key={shop} shopId={shop} /> :
      <section className={styles.prompt}>
        {shops.length ? <>
          <Cctv size={32} aria-hidden />
          <h2>选择门店查看监控</h2>
          <p>每次仅连接一家门店的摄像头。</p>
          <div className={styles.choices}>{shops.map(s =>
            <Link prefetch={false} className="b-button-secondary" key={s.id}
              href={{ pathname: MERCHANT_ROUTES.MONITOR, query: { shop: s.id } }}>
              <Store size={15} aria-hidden />{s.name}
            </Link>)}</div>
        </> : <>
          <Store size={32} aria-hidden />
          <h2>尚未登记门店</h2>
          <p>登记门店后，即可绑定摄像头并配置视频墙。</p>
          <Link className="b-button-primary" href={MERCHANT_ROUTES.STORES}>前往门店管理</Link>
        </>}
      </section>}
  </div>;
}
