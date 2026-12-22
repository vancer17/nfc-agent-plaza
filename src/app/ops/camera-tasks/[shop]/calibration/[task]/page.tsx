/** 电脑单镜标定任务。独立校验账号和门店，画面、草稿与提交授权仅由任务接口提供。 */
import { notFound } from "next/navigation";
import type { JSX } from "react";
import { CalibrationEditor } from "@/components/monitor/calibration/editor";
import { calibrationPath } from "@/domain/workspace-access";
import { requireWorkspacePage } from "@/server/workspace-page";
import { calibrationEnabled } from "@/server/monitor/calibration-bridge";
import { hasMonitorChannels } from "@/server/monitor/authorized-channels";

export const metadata = { title: "客流标定 · AI 超市", robots: { index: false, follow: false }, referrer: "no-referrer" };

/** 独立任务不继承现场取景码和商家菜单。切换用户或任务会重建编辑器。 */
export default async function Page({ params }: { params: Promise<{shop: string; task: string}> }): Promise<JSX.Element> {
  const { shop, task } = await params;
  const path = "/ops/camera-tasks/" + shop + "/calibration/" + task;
  if (!calibrationPath.test(path) || !calibrationEnabled()) notFound();
  const { account } = await requireWorkspacePage("monitor.view", shop, path);
  if (!account || !hasMonitorChannels(account, shop)) notFound();
  return <main className="b-site"><CalibrationEditor key={account.sessionId + task} shop={shop} task={task} sessionId={account.sessionId} /></main>;
}
