/** 单通道播放器。优先显示同帧行人识别，分析不可用时自动恢复原始 WebRTC 直播。 */
"use client";

import { CameraOff, RotateCw, UsersRound } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { MonitorCamera } from "@/domain/monitor";
import type { AnalysisFrame } from "@/domain/monitor-analysis";
import { AnalysisCanvas, FrameTime } from "./analysis-view";
import { readAnalysisFrame, useAnalysisFrame } from "./use-analysis-frame";
import styles from "./camera-player.module.css";

/** 已通过本店机位配置筛选的预览目标。 */
interface PlayerProps {
  shopId: string;
  camera: MonitorCamera;
  quality: "main" | "sub";
  onLocked: () => void;
}

/** 只订阅可见机位。服务端等待下一帧，避免传回相同图片。无需配置或发布门线与区域。 */
export function CameraPlayer(props: PlayerProps) {
  const { shopId, camera, onLocked } = props;
  const path = "/api/merchant/shops/" + encodeURIComponent(shopId) + "/monitor/cameras/" + encodeURIComponent(camera.id);
  const read = useCallback((signal: AbortSignal, after?: Pick<AnalysisFrame, "session" | "sequence">) =>
    readAnalysisFrame(path, { mode: "live", after }, signal, onLocked), [path, onLocked]);
  const { frame, error } = useAnalysisFrame(read, 50);

  if (!frame) {
    if (!error) return <div className={styles.state} role="status"><span className={styles.wait}>正在连接…</span></div>;
    return <>
      <WebRTCPlayer {...props} />
      <span className={styles.unavailable} title={error}>识别暂停 · 自动重试</span>
    </>;
  }
  return <>
    <AnalysisCanvas frame={frame} label={camera.name + "实时画面"} className={styles.video} />
    <div className={styles.overlay}>
      <span><UsersRound size={14} aria-hidden />识别 {frame.tracks.length} 人</span>
      <FrameTime at={frame.at} />
    </div>
  </>;
}

/** 等待本机候选地址收集完毕，一次性发送完整 SDP，无需客户端访问网关信令端口。 */
function gather(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise(resolve => {
    /** 部分网卡收集较慢，超时后使用已有候选。 */
    function done(): void {
      clearTimeout(timer);
      peer.onicegatheringstatechange = null;
      signal.removeEventListener("abort", done);
      resolve();
    }
    const timer = setTimeout(done, 1800);
    peer.onicegatheringstatechange = () => { if (peer.iceGatheringState === "complete") done(); };
    signal.addEventListener("abort", done, { once: true });
  });
}

/** 每个已挂载的机位拥有一条接收连接。优先检查帧数避免断流时媒体时钟空转，失败后退避重试。 */
export function WebRTCPlayer({ shopId, camera, quality, onLocked }: PlayerProps) {
  const video = useRef<HTMLVideoElement>(null);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState("连接中");
  const [offlineSince, setOfflineSince] = useState("");
  const { id, sourceId } = camera;
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    let dispose = (): void => {};
    let delay = 1000;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;

    /** 只在上一条连接彻底释放后重建，避免同一格并发协商。 */
    async function connect(player: HTMLVideoElement): Promise<void> {
      if (stopped) return;
      if (typeof RTCPeerConnection === "undefined") {
        setState("浏览器不支持 WebRTC");
        return;
      }
      setState("连接中");
      const peer = new RTCPeerConnection({ iceServers: [] });
      const controller = new AbortController();
      const { signal } = controller;
      let last = -1, seen = performance.now(), playing = false;
      /** 停止播放并取消尚未完成的协商和看门计时器。 */
      function close(): void {
        controller.abort();
        clearInterval(watch);
        peer.onconnectionstatechange = null;
        peer.ontrack = null;
        peer.close();
        player.srcObject = null;
      }
      /** 清除旧帧，不将最后一次收到的画面误显示为直播。 */
      function fail(message: string): void {
        if (signal.aborted || stopped) return;
        close();
        const now = new Date().toLocaleTimeString("zh-CN", { hour12: false });
        setOfflineSince(previous => previous || now);
        setState(message);
        timer = setTimeout(() => void connect(player), delay);
        delay = Math.min(delay * 2, 30000);
      }
      const watch = setInterval(() => {
        const progress = player.getVideoPlaybackQuality?.().totalVideoFrames ?? player.currentTime;
        if (player.readyState >= 2 && progress !== last && progress > 0) {
          last = progress;
          seen = performance.now();
          if (!playing) {
            setOfflineSince("");
            setState("直播");
            playing = true;
            delay = 1000;
          }
        } else if (performance.now() - seen > (playing ? 6500 : 21000)) {
          fail("视频中断");
        }
      }, 1000);
      dispose = close;
      try {
        peer.onconnectionstatechange = () => {
          if (peer.connectionState === "failed") fail("网络中断");
        };
        peer.ontrack = ({ track }) => {
          if (signal.aborted) return;
          player.srcObject = new MediaStream([track]);
          void player.play().catch(() => fail("播放失败"));
        };
        peer.addTransceiver("video", { direction: "recvonly" });
        await peer.setLocalDescription(await peer.createOffer());
        await gather(peer, signal);
        if (signal.aborted) return;
        const response = await fetch("/api/merchant/shops/" + encodeURIComponent(shopId) + "/monitor/playback", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cameraId: id, quality, sdp: peer.localDescription?.sdp }), signal,
        });
        if (signal.aborted) return;
        if (response.status === 401) { close(); onLocked(); return; }
        if (!response.ok) {
          fail(response.status === 503 ? "网关不可用" : response.status === 404 ? "机位不可用" : "视频离线");
          return;
        }
        const { sdp } = await response.json() as { sdp: string };
        if (!signal.aborted) await peer.setRemoteDescription({ type: "answer", sdp });
      } catch {
        fail("连接失败");
      }
    }
    // 避免开发环境严格模式的探测挂载创建多余的会话。
    timer = setTimeout(() => void connect(element), 0);
    return () => { stopped = true; clearTimeout(timer); dispose(); };
  }, [shopId, id, sourceId, quality, retry, onLocked]);

  const live = state === "直播";
  return <>
    <video className={styles.video} ref={video} aria-label={camera.name + "实时画面"} muted autoPlay playsInline />
    {live ? <span className={styles.live}>直播 · {quality === "sub" ? "子码流" : "主码流"}</span>
      : <div className={styles.state} role="status">
        {state === "连接中" ? <span className={styles.wait}>{offlineSince ? "正在重连" : "正在连接"}</span>
          : state === "浏览器不支持 WebRTC" ? <span>{state}</span>
          : <><CameraOff size={20} aria-hidden /><span>{state}</span>
            <small>{offlineSince} 起离线，自动重试中</small>
            <button type="button" onClick={() => setRetry(n => n + 1)}><RotateCw size={13} />重试</button></>}
      </div>}
  </>;
}
