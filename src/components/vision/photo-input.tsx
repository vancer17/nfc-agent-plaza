/** 点选拍照才请求相机权限。素材只在当前编辑器中预览，须主动点击生成或识别才上传。 */
"use client";

import { useEffect, useId, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { Camera, ImagePlus, X } from "lucide-react";
import { DesktopCamera, photoAccept } from "@/components/b1/photo-capture";
import styles from "./vision.module.css";

interface PhotoProps {
  file?: File;
  disabled?: boolean;
  onChange: (file?: File) => void;
  children?: ReactNode;
  compact?: boolean;
}

function Preview({ file }: { file: File }) {
  const preview = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    if (preview.current) preview.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);
  // eslint-disable-next-line @next/next/no-img-element -- 预览仅存在于浏览器的临时对象地址。
  return <img ref={preview} alt="已选照片" />;
}

export function PhotoInput({ file, disabled, onChange, children, compact = false }: PhotoProps) {
  const album = useRef<HTMLInputElement>(null);
  const capture = useRef<HTMLInputElement>(null);
  const controlsId = useId();
  const [replacing, setReplacing] = useState(false);
  const [camera, setCamera] = useState(false);
  const [error, setError] = useState("");

  /** 更换期间保留现有预览，仅在新图通过校验或明确移除时通知外层编辑器。 */
  function changePhoto(next?: File) {
    if (next && (!photoAccept.split(",").includes(next.type) || !next.size || next.size > 25 * 1024 * 1024)) {
      setError("请选择 25 MiB 以内的 JPEG、PNG 或 WebP 图片。");
      return;
    }
    setError("");
    setReplacing(false);
    onChange(next);
  }

  function pick(event: ChangeEvent<HTMLInputElement>) {
    const next = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (next) changePhoto(next);
  }

  function take() {
    setError("");
    if (/Android|iPhone|iPad|iPod/iu.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) capture.current?.click();
    else setCamera(true);
  }

  function choose() {
    setError("");
    album.current?.click();
  }

  return <>
    {compact && file && <div className={styles.attachment}>
      <button type="button" className={styles.changePhoto} disabled={disabled}
        aria-label={replacing ? "取消更换" : "更换照片"} aria-expanded={replacing} aria-controls={controlsId}
        onClick={() => { setError(""); setReplacing(!replacing); }}>
        <Preview file={file} />
        {replacing ? "取消" : "更换"}
      </button>
      <button type="button" className={styles.removePhoto} disabled={disabled}
        aria-label="移除图片" onClick={() => changePhoto()}>
        <X size={18} aria-hidden="true" />
      </button>
    </div>}
    <div id={controlsId} className={styles.controls} hidden={compact && !!file && !replacing}>
      <button type="button" className={styles.tool} disabled={disabled} onClick={take} aria-label="拍照">
        <Camera size={17} aria-hidden="true" /><span>拍照</span>
      </button>
      <button type="button" className={styles.tool} disabled={disabled} onClick={choose}
        aria-label={compact ? "从相册选择" : undefined}>
        <ImagePlus size={17} aria-hidden="true" /><span>{compact ? "相册" : "上传图片"}</span>
      </button>
      {children}
    </div>
    <input ref={album} type="file" hidden disabled={disabled} aria-label="选择识别图片" accept={photoAccept} onChange={pick} />
    <input ref={capture} type="file" hidden disabled={disabled} aria-label="拍摄识别图片" accept={photoAccept}
      capture="environment" onChange={pick} />
    {camera && <DesktopCamera onChoose={choose} onPhoto={changePhoto} onClose={() => setCamera(false)} />}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {file && !compact && <div className={styles.preview}>
      <Preview file={file} />
      <span>{file.name}</span>
      <button type="button" aria-label="移除识别图片" disabled={disabled} onClick={() => changePhoto()}>
        <X size={18} aria-hidden="true" />
      </button>
    </div>}
  </>;
}
