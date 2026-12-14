/** 门店经营数据页面。 */
import {StoreDashboard,type DashboardQuery} from "@/components/merchant-dashboard/store-dashboard";
export const metadata = { title: "数据触点 · AI 超市" };
export const dynamic="force-dynamic";
export default async function Page({searchParams}:{searchParams:Promise<DashboardQuery>}) {
  return <StoreDashboard view="touchpoints" query={await searchParams}/>;
}
