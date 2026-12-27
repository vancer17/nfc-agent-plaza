/** 在 Node 收到 HTTP 请求时记录直接连接的来源。覆盖客户端同名头，避免仅凭 Host 或转发头认领原门店。 */
import { subscribe } from "node:diagnostics_channel";
import type { IncomingMessage } from "node:http";

const state = globalThis as typeof globalThis & { plazaPeerChecked?: boolean };

export function recordLocalPeer() {
  if (state.plazaPeerChecked) return;
  state.plazaPeerChecked = true;
  subscribe("http.server.request.start", event => {
    const { request } = event as { request: IncomingMessage };
    const ip = request.socket.remoteAddress;
    request.headers["x-plaza-local-peer"] =
      ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1" ? "1" : "0";
  });
}
