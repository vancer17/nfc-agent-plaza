/**
 * 限时维护任务中的单路手机取景。只使用当前任务获准的通道，不提供商家导航、
 * 统计或摄像头控制接口。配对和维护锁由上游管理，预览与定格均由播放器管理。
 */
"use client";

import { Cctv, Grid3X3, LogOut, Maximize, Minimize, Pause, Play, ScanLine, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState, type JSX } from "react";
import type { MonitorChannel } from "@/domain/monitor";
import { MonitorPlayer } from "./monitor-player";
import styles from "./install-view.module.css";

/** 来自现场任务的授权列表和会话动作。 */
interface InstallProps {
  shopId: string;
  shopName: string;
  channels: MonitorChannel[];
  onExpired: () => void;
  onRefresh: () => void;
  onLogout: () => void;
}

/** 播放器只接收一个已经授权的通道。 */
type FinderProps = Pick<InstallProps, "shopId" | "onExpired" | "onRefresh"> & { channel: MonitorChannel };

/** 将定格和全屏限制在当前机位版本内，换路或撤权即销毁。 */
function Finder({ shopId, channel, onExpired, onRefresh }: FinderProps): JSX.Element {
  const stage = useRef<HTMLElement>(null);
  const [grid, setGrid] = useState(true);
  const [frozen, setFrozen] = useState(false);
  const [wide, setWide] = useState(false);

  useEffect(
    /** 用户使用系统手势退出全屏时，恢复控件与维护提示。 */
    (): (() => void) => {
      /** 只响应当前取景器的原生全屏状态。 */
      function sync(): void {
        setWide(document.fullscreenElement === stage.current);
      }
      /** 在不支持原生全屏的浏览器中提供相同的键盘退出动作。 */
      function escape(event: KeyboardEvent): void {
        if (event.key === "Escape" && !document.fullscreenElement) setWide(false);
      }
      document.addEventListener("fullscreenchange", sync);
      document.addEventListener("keydown", escape);
      /** 移除本机位的页面事件。 */
      return (): void => {
        document.removeEventListener("fullscreenchange", sync);
        document.removeEventListener("keydown", escape);
      };
    }, [],
  );

  /** 手机浏览器拒绝原生全屏时保留页面内的整屏取景。 */
  async function toggleFullscreen(): Promise<void> {
    if (!wide) {
      setWide(true);
      try { await stage.current?.requestFullscreen?.(); } catch { /* 继续使用页面内取景。 */ }
    } else {
      if (document.fullscreenElement === stage.current) {
        try { await document.exitFullscreen(); } catch { /* 依据原生全屏状态显示退出入口。 */ }
      }
      setWide(Boolean(document.fullscreenElement && document.fullscreenElement === stage.current));
    }
  }

  return <section ref={stage} className={styles.stage} data-full={wide} aria-label="取景器">
    {wide && <div className={styles.caption}>维护中 · {channel.label}</div>}
    <div className={styles.picture}>
      <MonitorPlayer shopId={shopId} channel={channel} active install grid={grid} frozen={frozen}
        heat={false} metric="dwell" period="5m" range="auto" opacity={80}
        onExpired={onExpired} onRefresh={onRefresh} />
    </div>
    <div className={styles.toolbar}>
      <button type="button" aria-pressed={grid}
        onClick={/** 只改变全画幅上的辅助线。 */ (): void => setGrid(!grid)}>
        <Grid3X3 size={17} />网格
      </button>
      <button type="button" aria-pressed={frozen}
        onClick={/** 发出定格意图，实际收到的帧和帧龄由播放器标识。 */ (): void => setFrozen(!frozen)}>
        {frozen ? <Play size={17} /> : <Pause size={17} />}{frozen ? "恢复实时" : "定格"}
      </button>
      <button type="button" onClick={toggleFullscreen}>
        {wide ? <Minimize size={17} /> : <Maximize size={17} />}{wide ? "退出全屏" : "全屏"}
      </button>
    </div>
  </section>;
}

/** 进入维护任务后直接取景首路。当前机位被撤权时，等待显式选择其他设备。 */
export function InstallView({ shopId, shopName, channels, onExpired, onRefresh, onLogout }: InstallProps): JSX.Element {
  const [selected, select] = useState(channels[0]?.id ?? "");
  const channel = channels.find(
    /** 目录轮询可能改变顺序和设备名，始终依照当前授权标识选择。 */
    (item): boolean => item.id === selected,
  );

  return <div className={styles.install}>
    <header>
      <ScanLine size={24} aria-hidden="true" />
      <div><h1>现场取景</h1><p>{shopName}</p></div>
      <button type="button" onClick={onLogout}><LogOut size={16} />结束配对</button>
    </header>
    <p className={styles.notice}>
      <TriangleAlert size={16} aria-hidden="true" />
      <span><strong>维护中</strong>本计划的统计和店内预览均已暂停。</span>
    </p>
    {!!channels.length && <div className={styles.devices}>
      <Cctv size={19} aria-hidden="true" />
      {channels.length === 1 && channel ? <strong>{channel.label}</strong> : (
        <select aria-label="取景摄像头" value={channel?.id ?? ""}
          onChange={/** 新通道始终从实时状态开始取景。 */ (event): void => select(event.currentTarget.value)}>
          {!channel && <option value="" disabled>选择摄像头</option>}
          {channels.map(
            /** 仅在选择器展示任务实际授权的设备。 */
            (item): JSX.Element => <option key={item.id} value={item.id}>{item.label}</option>,
          )}
        </select>
      )}
      {channel && <span data-online={channel.online}>{channel.online ? "在线" : "离线"}</span>}
    </div>}
    {channel ? <Finder key={shopId + ":" + channel.id + ":" + channel.version}
      shopId={shopId} channel={channel} onExpired={onExpired} onRefresh={onRefresh} />
      : <div className={styles.unavailable}>
        <p role="status">{channels.length ? "请重新选择取景摄像头。" : "当前任务暂无可取景的摄像头。"}</p>
        <button type="button" onClick={onRefresh}>刷新设备列表</button>
      </div>}
    <footer>
      <p>请用支架或厂商 App 调整角度。移动后请重新核对画幅和隐私遮挡。</p>
      <p>退出取景后，采集继续，统计保持暂停。</p>
    </footer>
  </div>;
}
