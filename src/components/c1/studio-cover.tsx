/** 内容工作台封面。浏览器仅从当前版本的私有 MP4 解码，预览与下载共用同一画布。 */
import { useEffect, useRef, useState, type ReactElement } from "react";
import { Download } from "lucide-react";
import type { StudioVersion } from "@/domain/c1/studio";
import { clock } from "./studio-view";
import s from "./studio-publication.module.css";

/** 以真实中文字体宽度换行，长标题逐步缩小，避免截断。 */
function overlay(context: CanvasRenderingContext2D, title: string): void {
  const {width, height} = context.canvas;
  const margin = width * .07, available = width - margin * 2;
  let size = Math.max(10, Math.round(Math.min(width, height) * .09));
  let rows: string[] = [];
  do {
    context.font = "700 " + size + "px system-ui,sans-serif";
    rows = [];
    let line = "";
    for (const char of title) {
      if (line && context.measureText(line + char).width > available) {
        rows.push(line);
        line = "";
      }
      line += char;
    }
    rows.push(line);
    if (rows.length * size * 1.35 < height * .52 || size <= 5) break;
    size -= 1;
  } while (size > 0);
  const bottom = height * .87;
  const fade = context.createLinearGradient(0, Math.max(0, bottom - rows.length * size * 1.7), 0, height);
  fade.addColorStop(0, "rgba(0,0,0,0)");
  fade.addColorStop(1, "rgba(0,0,0,.8)");
  context.fillStyle = fade;
  context.fillRect(0, 0, width, height);
  context.fillStyle = "white";
  context.shadowColor = "rgba(0,0,0,.8)";
  context.shadowBlur = size * .2;
  rows.forEach(/** 从底部向上预留所有行的位置。 */ (row, index) =>
    context.fillText(row, margin, bottom - (rows.length - index - 1) * size * 1.35, available));
}

/** 在浏览器新建一次本地下载并释放临时链接。 */
function download(canvas: HTMLCanvasElement, version: number, failure: () => void): void {
  canvas.toBlob(/** 仅下载已成功解码的版本。 */ blob => {
    if (!blob) return failure();
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "封面-第" + version + "版.jpg";
    link.click();
    window.setTimeout(/** 给浏览器接管下载留出时间。 */ () => URL.revokeObjectURL(link.href), 1000);
  }, "image/jpeg", .94);
}

/** 封面标题只写入图片，视频的文字和实际帧不受影响。 */
export function StudioCover({version, title, time, candidates, current, choose, disabled}: {
  version: StudioVersion; title: string; time: number; candidates: number[]; current?: number;
  choose: (time: number) => void; disabled: boolean;
}): ReactElement {
  const display = useRef<HTMLCanvasElement>(null);
  const [image, setImage] = useState<{at: number; frame?: HTMLCanvasElement}>();
  const [issue, setIssue] = useState("");
  const ready = image?.at === time && !!image.frame;
  useEffect(/** 选帧变化时重新取得干净画面，修改标题时无需重复解码。 */ () => {
    const movie = document.createElement("video");
    movie.playsInline = true;
    movie.muted = true;
    /** 元数据可用后按当前版本的成片毫秒数定位。 */
    movie.onloadedmetadata = () => { movie.currentTime = time / 1000; };
    /** 复制实际像素，避免画布换字时残留上一版文字。 */
    movie.onseeked = () => {
      const frame = document.createElement("canvas");
      frame.width = movie.videoWidth;
      frame.height = movie.videoHeight;
      const context = frame.getContext("2d");
      if (!context) return setImage({at: time});
      context.drawImage(movie, 0, 0);
      setImage({at: time, frame});
    };
    /** 视频读取失败时仍可使用文案和下载原片。 */
    movie.onerror = () => setImage({at: time});
    movie.src = version.url;
    return /** 阻止慢速旧帧覆盖刚选取的封面。 */ () => {
      movie.onloadedmetadata = movie.onseeked = movie.onerror = null;
      movie.removeAttribute("src");
    };
  }, [version.url, time]);

  useEffect(/** 文字编辑和图片加载同用这一张全尺寸画布。 */ () => {
    const {frame} = image ?? {};
    const canvas = display.current;
    if (!frame || !canvas) return;
    canvas.width = frame.width;
    canvas.height = frame.height;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.drawImage(frame, 0, 0);
    if (title.trim()) overlay(context, title.trim());
  }, [image, title]);

  return <section className={s.poster} aria-label="封面">
    <div className={s.surface}>
      <canvas aria-label="封面预览" ref={display} hidden={!ready}/>
      {!ready && <span>{image?.at === time ? "无法读取，试试其他画面" : "正在取帧…"}</span>}
    </div>
    <div className={s.picks}>
      {candidates.map(/** 缩略图带入相同媒体时间，不创建新的服务端文件。 */ at =>
        <button key={at} disabled={disabled} aria-pressed={at === time} aria-label={"选择封面 " + clock(at)}
          onClick={/** 保留其他发布资料。 */ () => choose(at)}>
          <video aria-hidden="true" src={version.url + "#t=" + at / 1000} muted playsInline preload="metadata"/>
          <span>{clock(at)}</span>
        </button>)}
    </div>
    {current !== undefined && <button disabled={disabled} className={s.framePick}
      onClick={/** 播放器打开发布窗口时已暂停。 */ () => choose(current)}>用当前画面 · {clock(current)}</button>}
    <button disabled={!ready} className={s.getImage} onClick={/** 交付与当前预览相同的图像。 */ () => {
      if (display.current) download(display.current, version.version, /** 图片编码失败。 */ () => setIssue("封面下载失败，请重试。"));
    }}><Download/>下载封面</button>
    {issue && <span role="alert">{issue}</span>}
  </section>;
}
