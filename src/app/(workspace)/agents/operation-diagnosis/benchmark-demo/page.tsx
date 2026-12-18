/** 模拟样本单独展示，真实门店报告中不会包含这些样本或分位。 */
import { requireWorkspacePath } from "@/server/workspace-page";
import Link from "next/link";
import { B1PeerExample } from "@/components/merchant-dashboard/b1-peer-example";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";

export const metadata = { title: "同商圈分位演示 · AI 超市" };

export default async function BenchmarkDemo() {
  await requireWorkspacePath("/agents/operation-diagnosis/benchmark-demo");
  return <div className="b-workspace-page">
    <MerchantPageHeader title="同商圈分位演示"><Link href="/agents/operation-diagnosis">返回经营诊断</Link></MerchantPageHeader>
    <B1PeerExample />
  </div>;
}
