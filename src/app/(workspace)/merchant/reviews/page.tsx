/** 门店经营数据页面。 */
import {StoreDashboard,type DashboardQuery} from "@/components/merchant-dashboard/store-dashboard";
export const metadata = { title: "顾客反馈 · AI 超市" };
export const dynamic="force-dynamic";
export default async function Page({searchParams}:{searchParams:Promise<DashboardQuery>}) {
  return <StoreDashboard view="reviews" query={await searchParams}/>;
}
