/**
 * 门店监控共用的用户可见设备状态，仅解释授权目录中的运行信息。
 * 预览的播放权限与预算仍由各自的授权接口和视频墙决定。
 */
import type { MonitorChannel } from "@/domain/monitor";

/** 展示摄像头的连接与绑定状态，旧目录只有在线标记时沿用对应文案。 */
export function deviceStatus(channel: MonitorChannel): string {
  switch (channel.device?.state) {
    case "connecting": return "连接中";
    case "retrying": return "重连中";
    case "disabled": return "已停用";
    case "auth_required": return "需重新授权";
    case "unbound": return "未绑定";
    case "offline": return "离线";
    default: return channel.online ? "在线" : "离线";
  }
}
