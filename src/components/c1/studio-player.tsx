/** 内容工作台的单一预览区。播放位置和时间线只来自当前原片或真实渲染版本。 */
import Image from "next/image";
import { useEffect, useImperativeHandle, useRef, useState, useSyncExternalStore, type ChangeEvent, type ReactElement, type ReactNode, type Ref } from "react";
import {
  ChevronDown, ChevronUp, Download, GalleryHorizontalEnd, Maximize, MessageSquarePlus, Minimize, Pause, Play, SkipBack, Sparkles,
  SkipForward, Type, Volume2, VolumeX,
} from "lucide-react";
import type { A2Asset } from "@/domain/a2/model";
import type { StudioReference, StudioVersion } from "@/domain/c1/studio";
import { aspect, clock, durationMs, effectLabel } from "./studio-view";
import s from "./creative-studio.module.css";

/** 手机竖屏优先看清成片，可显式展开时间线。 */
const compact = "(max-width: 646px)";
/** 横竖屏切换仅改变默认布局，保留用户的折叠选择。 */
function observeCompact(update: () => void): () => void {
  const media = window.matchMedia?.(compact);
  media?.addEventListener("change", update);
  return /** 卸载时解除窗口监听。 */ () => media?.removeEventListener("change", update);
}
/** 服务端与没有视口信息的测试环境沿用桌面布局。 */
function isCompact(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.(compact).matches;
}

/** 复用一个视频解码器，按真实镜头的入点顺序提取缩略图，避免每个镜头单独加载整部成片。 */
function Filmstrip({version}: {version: StudioVersion}): ReactElement {
  const strip = useRef<HTMLCanvasElement>(null);
  const {url, clips, durationMs: length} = version;
  useEffect(/** 在可见画面绘制各段镜头。换版和收起时间线时释放媒体连接。 */ () => {
    const canvas = strip.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context || !clips.length) return;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    let index = 0;
    /** 避开恰好处于转场的第一帧。 */
    function seek(): void {
      const clip = clips[index];
      video.currentTime = Math.min((clip.startMs + Math.min(120, (clip.endMs - clip.startMs) / 2)) / 1000, video.duration);
    }
    /** 只平铺一个片段的代表帧，时间线比例始终来自成片的毫秒区间。 */
    video.onseeked = (): void => {
      const clip = clips[index];
      const x = canvas.width * clip.startMs / length;
      const width = canvas.width * (clip.endMs - clip.startMs) / length;
      const tile = Math.max(1, Math.round(canvas.height * video.videoWidth / video.videoHeight));
      context.save();
      context.beginPath();
      context.rect(x, 0, width, canvas.height);
      context.clip();
      for (let left = x; left < x + width; left += tile) context.drawImage(video, left, 0, tile, canvas.height);
      context.restore();
      if (++index < clips.length) seek();
    };
    video.onloadedmetadata = seek;
    video.src = url;
    return /** 防止旧视频的 seeked 写入下一版的画布。 */ (): void => {
      video.onloadedmetadata = video.onseeked = null;
      video.removeAttribute("src");
      video.load();
    };
  }, [url, clips, length]);
  return <canvas ref={strip} className={s.filmstrip} width="1440" height="106" aria-hidden="true"/>;
}

/** 播放器的上方提供和当前素材或版本配套的操作。 */
interface PlayerProps {
  media: A2Asset | StudioVersion;
  capture: Ref<() => number | undefined>;
  zoomed: boolean;
  header: ReactNode;
  tools: ReactNode;
  zoom: () => void;
  reference?: StudioReference;
  position?: {version: number; atMs?: number};
  quote: (item: StudioReference) => void;
}

/** 单击播放或暂停，可通过时间尺、键盘和相邻镜头按钮定位。 */
export function StudioPlayer({media, capture, header, tools, zoomed, zoom, reference, quote, position}: PlayerProps): ReactElement {
  const video = useRef<HTMLVideoElement>(null);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [fold, setFolded] = useState<boolean>();
  const narrow = useSyncExternalStore(observeCompact, isCompact, isCompact);
  const folded = fold ?? narrow;
  const [failed, setFailed] = useState(false);
  const version = "version" in media ? media : undefined;
  const image = "kind" in media && media.kind === "image";
  const length = durationMs(media);
  const label = "name" in media ? media.name : "第 " + media.version + " 版";
  const progress = Math.min(100, time / Math.max(1, length) * 100);
  const ticks = Math.max(1, Math.min(8, Math.round(length / 1000)));

  useImperativeHandle(capture, /** 封面选帧只读取播放器的成片时间。 */ () =>
    /** 暂停并取得当前毫秒时刻，未解码时不伪造候选帧。 */ () => {
      const element = video.current;
      if (!element || element.readyState < HTMLMediaElement.HAVE_METADATA) return;
      element.pause();
      return Math.max(0, Math.min(length - 1, Math.floor(element.currentTime * 1000)));
    }, [length]);

  useEffect(/** 点对话里的时间标记时，切到对应稿并停在该帧，等待跨版换源后的元数据。 */ () => {
    const element = video.current;
    const ms = position?.atMs;
    if (!element || position?.version !== version?.version || ms === undefined || ms < 0 || ms >= length) return;
    /** 桌面和移动端都沿用浏览器解码后的真实时间。 */
    function locate(): void {
      if (!element || ms === undefined) return;
      element.pause();
      element.currentTime = ms / 1000;
      setTime(ms);
    }
    if (element.readyState >= HTMLMediaElement.HAVE_METADATA) locate();
    else element.addEventListener("loadedmetadata", locate, {once:true});
    return /** 换版时移除尚未执行的定位。 */ () => element.removeEventListener("loadedmetadata", locate);
  }, [position, version?.version, length]);

  /** 显式播放，保留原片声音。暂停或换片中断播放请求不算媒体错误。 */
  function toggle(): void {
    const element = video.current;
    if (!element) return;
    if (!element.paused) element.pause();
    else void element.play().catch(/** 向用户说明浏览器无法播放的原因。 */ (error: unknown) => {
      if (!(error instanceof DOMException && error.name === "AbortError")) setFailed(true);
    });
  }

  /** 在同一播放器内同步拖动和点击位置。 */
  function seek(ms: number): void {
    if (!video.current) return;
    video.current.currentTime = ms / 1000;
    setTime(ms);
  }
  /** 选取时间尺位置。 */
  function scrub(event: ChangeEvent<HTMLInputElement>): void { seek(event.target.valueAsNumber); }
  /** 播放中上一段返回镜头开头，靠近镜头起点时退到上一个镜头。 */
  function skip(next: boolean): void {
    if (!version) return;
    const points = version.clips.map(/** 从输出时间线中读取起始时间。 */ clip => clip.startMs);
    seek(next ? points.find(/** 略过当前起点。 */ start => start > time + 60) ?? length
      : points.reverse().find(/** 留出播放时钟误差。 */ start => start < time - 250) ?? 0);
  }

  /** 用版本和稳定轨道标识引用，不让助手根据拖动时间猜测。 */
  function pick(kind: StudioReference["kind"], id: string, startMs: number): void {
    video.current?.pause();
    seek(startMs);
    if (version?.editable) quote({kind, id, version:version.version});
  }
  const here = version?.clips.find(/** 结尾按最后一个可见帧定位。 */ clip =>
    clip.startMs <= Math.min(time, length - 1) && Math.min(time, length - 1) < clip.endMs);
  const slider = <input type="range" className={s.scrub} aria-label="定位播放位置" max={length} min={0}
    step={1} value={time} onChange={scrub} aria-valuetext={clock(time)} />;
  return <>
    <section className={s.player} aria-label="播放器">
      <div className={s.playerHead}>{header}</div>
      <div className={s.screen}>
        {failed ? <p role="alert">暂时无法预览，请尝试下载后查看。</p> : image
          ? <Image alt={label} src={media.url} fill unoptimized onError={/** 原片不可读时仍可返回。 */ () => setFailed(true)} />
          : <button className={s.playArea} onClick={toggle} aria-label={playing ? "暂停预览" : "播放预览"}>
            <video ref={video} src={media.url} playsInline muted={muted} preload="auto"
              onTimeUpdate={/** 将媒体时钟投影到时间线。 */ e => setTime(Math.round(e.currentTarget.currentTime * 1000))}
              onPlay={/** 以浏览器播放事件为准。 */ () => setPlaying(true)}
              onPause={/** 播完或手动暂停都归位。 */ () => setPlaying(false)}
              onError={/** 不可播放时保留原片和导出入口。 */ () => setFailed(true)}/>
          </button>}
      </div>
      <div className={s.transport}>
        {(!version || folded || zoomed) && !image && slider}
        <div className={s.clock}>{!image && <><span>{clock(time)}</span> / {clock(length)}</>}</div>
        {!image && <div className={s.move}>
          {!!version?.clips.length && <button aria-label="上一镜头" onClick={/** 返回前一个镜头。 */ () => skip(false)}><SkipBack/></button>}
          <button onClick={toggle} disabled={failed} aria-label={playing ? "暂停" : "播放"}>{playing ? <Pause/> : <Play/>}</button>
          {!!version?.clips.length && <button aria-label="下一镜头" onClick={/** 找到后一个镜头。 */ () => skip(true)}><SkipForward/></button>}
        </div>}
        <div className={s.display}>
          <span>{aspect(media)}</span>
          {!version && <a href={media.url} aria-label="下载原片" title="下载原片" download={label}><Download/></a>}
          {!image && <button onClick={/** 单独控制预览声音。 */ () => setMuted(!muted)} aria-label={muted ? "取消静音" : "静音"}>
            {muted ? <VolumeX/> : <Volume2/>}</button>}
          <button onClick={zoom} aria-label={zoomed ? "退出放大" : "放大预览"}>{zoomed ? <Minimize/> : <Maximize/>}</button>
        </div>
      </div>
    </section>
    {version && !zoomed && <section className={s.rail} aria-label="镜头时间线">
      <div className={s.tools}>
        <strong><GalleryHorizontalEnd/>镜头</strong>
        <button className={s.endFrame} onClick={/** 定位片尾，便于检查字幕和收尾画面。 */ () => {
          video.current?.pause(); seek(Math.max(0, length - 1200));
        }}>看片尾</button>
        {version.editable && here && <button onClick={/** 引用当前播放位置的镜头。 */ () =>
          pick("clip", here.id, here.startMs)}><MessageSquarePlus/>问助手</button>}
        {tools}
        <button aria-label={folded ? "展开时间线" : "折叠时间线"} onClick={/** 收起镜头区获得更大的画面。 */ () => setFolded(!folded)}>
          {folded ? <ChevronUp/> : <ChevronDown/>}
        </button>
      </div>
      {!folded && <div className={s.cutField}>
        <div className={s.ruler} aria-hidden="true">
          {Array.from({length: ticks + 1}, /** 根据时长均分时间尺。 */ (_, index) =>
            <span key={index} style={{left: index * 100 / ticks + "%"}}>{Number((index * length / ticks / 1000).toFixed(1))}s</span>)}
        </div>
        {slider}
        <div className={s.clips}>
          <Filmstrip version={version}/>
          {version.clips.map(/** 真实输出区间决定镜头条的位置和宽度。 */ (clip, index) => {
            const effect = effectLabel(version, clip.id);
            const name = "镜头 " + (index + 1) + " " + clip.label + (effect ? " · " + effect : "");
            return <button key={clip.id} title={name} aria-label={name}
              aria-pressed={reference?.kind === "clip" && reference.id === clip.id}
              onClick={/** 直接引用镜头。 */ () => pick("clip", clip.id, clip.startMs)}
              style={{left: clip.startMs / length * 100 + "%", width: (clip.endMs - clip.startMs) / length * 100 + "%"}}>
              {effect && <Sparkles className={s.effect} aria-hidden/>}
              <span>{clip.label || "镜头 " + (index + 1)} · {Number(((clip.endMs - clip.startMs) / 1000).toFixed(1))}s</span>
            </button>;
          })}
        </div>
        {version.subtitles.length > 0 && <div className={s.subtitles}>
          {version.subtitles.map(/** 仅显示工程内额外添加的字幕。 */ subtitle => {
            const effect = effectLabel(version, subtitle.id);
            const name = subtitle.text + (effect ? " · " + effect : "");
            return <button key={subtitle.id} title={name} aria-label={name}
              aria-pressed={reference?.kind === "subtitle" && reference.id === subtitle.id}
              onClick={/** 指定某一条字幕。 */ () => pick("subtitle", subtitle.id, subtitle.startMs)}
              style={{left: subtitle.startMs / length * 100 + "%", width: (subtitle.endMs - subtitle.startMs) / length * 100 + "%"}}>
              {effect ? <Sparkles aria-hidden/> : <Type/>}<span>{subtitle.text}</span>
            </button>;
          })}
        </div>}
        <span className={s.headMark} style={{left: progress + "%"}}/>
      </div>}
    </section>}
  </>;
}
