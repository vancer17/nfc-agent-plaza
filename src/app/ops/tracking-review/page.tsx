import type { Metadata } from "next";
import { TrackingReview } from "@/components/monitor/tracking-review";

export const metadata: Metadata = { title: "行人追踪候选核查 · AI 超市", robots: { index: false, follow: false } };

/** 无生产接口的本地核查入口，只呈现用户主动打开的回放包。 */
export default function Page() {
  return <TrackingReview />;
}
