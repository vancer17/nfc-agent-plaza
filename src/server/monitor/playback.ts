/** 管理已协商的 WebRTC 连接。签发 SDP 后媒体直连网关，退出账号必须单独关闭 WHEP 资源。 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getServerRuntimeConfig } from "@/config/runtime";
import { isMerchantSessionActive } from "@/server/merchant-context";
import { ShopError } from "@/server/shops/http";
import { requireOwnedShop, withShopDb } from "@/server/shops/store";
import { mediaPath, readPrivateConfig } from "./config";

type Playback = { id: string; resource: string };

/** 保存服务器内部的资源路径，不存登录 Cookie、网关口令、摄像头原始地址或 SDP。 */
function withPlaybackDb<T>(run: (db: DatabaseSync) => T): T {
  return withShopDb(db => {
    db.exec(`CREATE TABLE IF NOT EXISTS monitor_playbacks (
      id TEXT PRIMARY KEY, session TEXT NOT NULL, owner TEXT NOT NULL, shop TEXT NOT NULL,
      resource TEXT NOT NULL, closing INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS monitor_playbacks_session ON monitor_playbacks(session)`);
    return run(db);
  });
}

/** 只允许在固定信令端口删除本网关签发的同路径 UUID，任何外部地址或重定向都拒绝。 */
const resourcePattern = /^\/[a-zA-Z0-9_-]{1,90}\/[a-zA-Z0-9_-]{1,64}\/(main|sub)\/whep\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function closeResource({ id, resource }: Playback): Promise<void> {
  if (!resourcePattern.test(resource)) return;
  try {
    const { gatewayHost, gatewaySignalingPort } = getServerRuntimeConfig().monitor;
    const response = await fetch(`http://${gatewayHost}:${gatewaySignalingPort}${resource}`, {
      method: "DELETE", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(2000),
    });
    await response.body?.cancel();
    if (response.ok || response.status === 404) {
      withPlaybackDb(db => db.prepare("DELETE FROM monitor_playbacks WHERE id=?").run(id));
    }
  } catch {
    // 不影响账号退出。关闭记录留给后台任务重试，日志中不输出含 UUID 的网关地址。
  }
}

/** 先登记后复查，覆盖等待网关应答时注销、撤权以及跨工作进程并发注销。 */
export async function registerMonitorPlayback(
  sessionId: string, owner: string, shop: string, path: string, resource: string | null,
): Promise<string> {
  if (!resource || !resource.startsWith(`/${path}/whep/`) || !resourcePattern.test(resource)) {
    throw new ShopError(502, "监控网关未返回有效的播放会话。");
  }
  const id = randomUUID();
  try {
    withPlaybackDb(db => db.prepare(`INSERT INTO monitor_playbacks(id,session,owner,shop,resource)
      VALUES(?,?,?,?,?)`).run(id, sessionId, owner, shop, resource));
    if (!isMerchantSessionActive(sessionId)) throw new ShopError(401, "请重新登录。");
    requireOwnedShop(owner, shop);
    return id;
  } catch (error) {
    await closeResource({ id, resource });
    throw error;
  }
}

/** 浏览器只能释放本次登录、本店自己的画格。注销时由服务端释放整个会话。 */
export async function revokeMonitorPlayback(sessionId: string, single?: { id: string; shop: string }): Promise<void> {
  const rows = withPlaybackDb(db => db.prepare(`UPDATE monitor_playbacks SET closing=1
    WHERE session=? AND (? IS NULL OR (id=? AND shop=?)) RETURNING id,resource`)
    .all(sessionId, single?.id ?? null, single?.id ?? null, single?.shop ?? null)) as Playback[];
  await Promise.all(rows.map(closeResource));
}

/** 只在有播放记录时读取边缘配置，九宫格中同一登录只校验一次。 */
export async function checkMonitorPlayback(): Promise<void> {
  const rows = withPlaybackDb(db => db.prepare(`SELECT p.id, p.resource, p.session,
      p.closing OR s.id IS NULL AS revoked FROM monitor_playbacks p
    LEFT JOIN shops s ON s.id=p.shop AND s.owner=p.owner`).all()) as (Playback & { session: string; revoked: number })[];
  if (!rows.length) return;
  const paths = new Set<string>();
  try {
    const { sources } = await readPrivateConfig(getServerRuntimeConfig().monitor.privateConfigPath);
    for (const source of sources) {
      if (!source.enabled) continue;
      for (const quality of ["main", "sub"] as const) {
        if (source[quality]) paths.add("/" + mediaPath(source.shopId, source.id, quality));
      }
    }
  } catch { /* 无法核对机位时停止预览，配置恢复后由播放器重新协商。 */ }
  const valid = new Map<string, boolean>();
  const stale = rows.filter(row => {
    if (row.revoked || !paths.has(row.resource.slice(0, row.resource.lastIndexOf("/whep/")))) return true;
    if (!valid.has(row.session)) valid.set(row.session, isMerchantSessionActive(row.session));
    return !valid.get(row.session);
  });
  await Promise.all(stale.map(closeResource));
}

/** Web 服务重新启动时也接管原有记录，过期、被撤销、撤店或下线均由服务端停止推流。 */
const state = globalThis as typeof globalThis & { monitorPlaybackStarted?: boolean };
export function startMonitorPlaybackWorker(): void {
  if (state.monitorPlaybackStarted) return;
  state.monitorPlaybackStarted = true;
  async function tick() {
    try { await checkMonitorPlayback(); }
    catch { console.warn("监控播放会话校验失败，稍后重试。"); }
    setTimeout(tick, 5000).unref();
  }
  void tick();
}
