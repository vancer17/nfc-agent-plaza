/** 服务启动时登记 A1 任务采集起点，并接管待处理的 A2 成片任务。 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    const { recordLocalPeer } = await import("./server/auth/peer");
    recordLocalPeer();
    const { withShopDb } = await import("./server/shops/store");
    const { initializeA1Funnel } = await import("./server/shops/a1-funnel");
    withShopDb(initializeA1Funnel);
    const { startMonitorPlaybackWorker } = await import("./server/monitor/playback");
    startMonitorPlaybackWorker();
    const { startGenerationWorker } = await import("./server/a2/generation-worker");
    startGenerationWorker();
    const { startCutoutWorker } = await import("./server/a2/cutout");
    startCutoutWorker();
    const {startChatRunWorker}=await import("./server/b1/chat-runs");
    startChatRunWorker();
  }
}
