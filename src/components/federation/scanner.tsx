/** 接收邀请时的手动扫码和单图选择器。识别结果仅回填草稿，由用户明确提交。 */
"use client";

import { Camera, ImagePlus } from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent, type JSX } from "react";
import { LinkError } from "./client";
import { decode, validatePng } from "./qr";
import styles from "./federation.module.css";

/** 仅在管理员点击扫码后访问本机相机，退出、隐藏或识别成功都及时释放。 */
export function Scanner({ onRead }: { onRead: (value: string) => void }): JSX.Element {
  const video = useRef<HTMLVideoElement>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const supported = window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;

  /** 只保留格式错误等显式提示。 */
  function fail(err: unknown): void {
    setError(err instanceof LinkError ? err.message : "无法识别，请检查浏览器相机权限或改用粘贴邀请。");
    setOpen(false);
  }
  useEffect(/** 只允许一路相机和一次解码在途。 */ () => {
    if (!open) return;
    let cancelled = false;
    let stream: MediaStream | undefined;
    let timer: number | undefined;
    /** 停止页面拥有的全部视频轨道。 */
    function release(): void {
      window.clearTimeout(timer);
      stream?.getTracks().forEach(/** 浏览器结束相机指示。 */ (track): void => track.stop());
    }
    /** 逐帧识别并限制解码频率。 */
    async function read(): Promise<void> {
      if (cancelled || !video.current) return;
      try {
        const value = await decode(video.current);
        if (cancelled) return;
        if (value) {
          onRead(value);
          setOpen(false);
        } else timer = window.setTimeout(read, 400);
      } catch (err) { if (!cancelled) fail(err); }
    }
    /** 相机授权弹层等待期间允许用户取消操作。 */
    async function start(): Promise<void> {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 } }, audio: false,
        });
        if (cancelled || !video.current) return release();
        video.current.srcObject = stream;
        await video.current.play();
        await read();
      } catch (err) { if (!cancelled) fail(err); }
    }
    /** 相机轨道在切至后台时立即停止，回到页面后不自动重新打开。 */
    function hide(): void {
      if (!document.hidden) return;
      cancelled = true;
      release();
      setOpen(false);
    }
    document.addEventListener("visibilitychange", hide);
    void start();
    /** 弹窗关闭和识别成功后都销毁相机。 */
    return (): void => {
      cancelled = true;
      release();
      document.removeEventListener("visibilitychange", hide);
    };
  }, [open, onRead]);

  /** 单图导入使用与相机相同的离线解码逻辑。 */
  async function upload(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setLoading(true);
    setError("");
    onRead("");
    try {
      await validatePng(file);
      const image = await createImageBitmap(file);
      try {
        const value = await decode(image);
        if (value) onRead(value);
      } finally { image.close(); }
    } catch (err) { fail(err); }
    finally { setLoading(false); }
  }
  return <>
    <div className={styles.row}>
      <label className={styles.upload}>
        <ImagePlus size={16} />{loading ? "识别中…" : "导入 PNG 原图"}
        <input type="file" accept="image/png" disabled={loading || open} onChange={upload} />
      </label>
      {supported && <button type="button" disabled={loading}
        onClick={/** 识别新邀请时清除之前的值。 */ (): void => { onRead(""); setError(""); setOpen(!open); }}>
        <Camera size={16} />{open ? "停止扫码" : "相机扫码"}
      </button>}
    </div>
    {!supported && <p>扫码需要安全连接与相机权限。当前可粘贴邀请或导入原图。</p>}
    {open && <video ref={video} playsInline muted className={styles.video} aria-label="对准单个邀请二维码" />}
    {error && <p className={styles.error} role="alert">{error}</p>}
  </>;
}
