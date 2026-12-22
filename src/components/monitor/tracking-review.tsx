/** 行人追踪的本地核查页：同帧原画幅、观测证据和业务事件，不连接现场服务。 */
"use client";

import { useEffect, useRef, useState, type JSX } from "react";
import { z } from "zod";
import { analysisBoxes, analysisFields, channelId, trackingMetadata, validAnalysis } from "@/domain/monitor";
import { TrackingBoxes } from "./tracking";
import styles from "./tracking-review.module.css";

/** 在解码前核对JPEG实际尺寸与本帧声明，不把缩略图当作高清原画幅。 */
function reviewImage(value: string, size: [number, number]): boolean {
  if (value.length > 16 * 1024 * 1024 || !value.startsWith("data:image/jpeg;base64,")) return false;
  const payload = value.slice(23);
  if (payload.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return false;
  const bytes = atob(value.slice(23));
  const byte = (offset: number): number => bytes.charCodeAt(offset);
  const word = (offset: number): number => byte(offset) * 256 + byte(offset + 1);
  if (word(0) !== 0xffd8 || word(bytes.length - 2) !== 0xffd9) return false;
  for (let offset = 2; offset + 4 < bytes.length;) {
    if (byte(offset++) !== 255) return false;
    while (byte(offset) === 255) offset++;
    const marker = byte(offset++), length = word(offset);
    if (length < 2 || offset + length > bytes.length || marker === 0xda) return false;
    if (marker >= 0xc0 && marker <= 0xc3) return length >= 8 && word(offset + 3) === size[1] && word(offset + 5) === size[0];
    offset += length;
  }
  return false;
}

/** 与原画幅采集边界一致，支持横竖屏，像素总量不超过DCI 4K。 */
const imageSize = z.tuple([z.int().min(2).max(4096), z.int().min(2).max(4096)])
  .refine(([width, height]) => width % 2 === 0 && height % 2 === 0 && width * height <= 4096 * 2160);

const frameSchema = z.strictObject({
  ...analysisFields, boxes: analysisBoxes,
  channel: channelId, seq: z.int().positive(), at: z.number().finite(),
  pts: trackingMetadata.shape.source,
  status: z.enum(["observed", "unavailable"]),
  image: z.string().max(16 * 1024 * 1024), imageSize,
}).refine((frame) => reviewImage(frame.image, frame.imageSize))
  .refine((frame) => frame.status === "observed"
  ? validAnalysis(frame) && frame.analysisVersion === 2 && !!frame.tracking && frame.tracking.source.num === frame.pts.num &&
    frame.tracking.source.den === frame.pts.den
  : frame.boxes.length === 0 && frame.tracking === undefined && frame.analysisVersion === undefined);

/** 核查包只包含用户主动选择的本地文件，图像不能引用外部网络。 */
export const trackingReviewSchema = z.strictObject({
  schema: z.literal("tracking-review-v2"), revision: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.enum(["frozen", "inference"]), inputDigest: z.string().max(64),
  channels: z.record(channelId, z.strictObject({
    label: z.string().max(40), ruleVersion: z.string().max(128), positionVerified: z.boolean(), sourceSize: imageSize,
  })).refine((channels) => Object.keys(channels).length > 0 && Object.keys(channels).length <= 64),
  frames: frameSchema.array().min(1).max(9000),
  events: z.strictObject({ key: z.string().max(128), kind: z.string().max(64), at: z.number().finite(),
    seconds: z.number().finite().nonnegative() }).array().max(50000),
  summary: z.record(z.string(), z.unknown()).array().max(10000),
}).refine((data) => {
  const previous = new Map<string, number>();
  for (const frame of data.frames) {
    if (!Object.prototype.hasOwnProperty.call(data.channels, frame.channel) ||
      frame.at < (previous.get(frame.channel) ?? -Infinity)) return false;
    const [width, height] = data.channels[frame.channel].sourceSize;
    if (!(frame.imageSize[0] === width && frame.imageSize[1] === height) &&
      !(frame.imageSize[0] === 544 && frame.imageSize[1] === 320)) return false;
    previous.set(frame.channel, frame.at);
  }
  return true;
});

/** 换帧先隐藏旧图和框，等本张JPEG加载完成后才一起显示，防止快速拖动时错帧。 */
function FrameView({ frame, nativePixels }: { frame: z.infer<typeof frameSchema>; nativePixels: boolean }): JSX.Element {
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  return <div className={`${styles.viewport} ${nativePixels ? styles.native : ""}`}>
    <section className={styles.viewer} aria-label="同源帧与候选结果"
      style={{ width: nativePixels ? frame.imageSize[0] : "100%", aspectRatio: `${frame.imageSize[0]} / ${frame.imageSize[1]}` }}>
    {/* 核查只显示本地包内通过画幅验证的图像。 */}
    {/* eslint-disable-next-line @next/next/no-img-element */}
    <img src={frame.image} alt={`核查源帧 ${frame.seq}`} style={{ visibility: ready ? "visible" : "hidden" }}
      onLoad={() => setReady(true)} onError={() => { setReady(false); setFailed(true); }} />
    {ready && <TrackingBoxes boxes={frame.boxes} tracking={frame.tracking} />}
    {!ready ? <span className={styles.unavailable}>{failed ? "图像无法解码" : "图像加载中"}</span>
      : frame.status === "unavailable" && <span className={styles.unavailable}>分析缺测</span>}
    </section>
  </div>;
}

/** 单独的人工核查入口，不创建生产订阅、不写正式账本、不上传所选图像。 */
export function TrackingReview({ initialData }: { initialData?: unknown } = {}): JSX.Element {
  const [data, setData] = useState<z.infer<typeof trackingReviewSchema> | undefined>(() => {
    const parsed = trackingReviewSchema.safeParse(initialData);
    return parsed.success ? parsed.data : undefined;
  });
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState("");
  const [nativePixels, setNativePixels] = useState(false);
  const loadGeneration = useRef(0);
  const current = data?.frames[index];

  useEffect(() => {
    if (!playing || !data || index >= data.frames.length - 1) return;
    const delay = Math.max(50, Math.min(5000, (data.frames[index + 1].at - data.frames[index].at) * 1000));
    const timer = window.setTimeout(() => setIndex(index + 1), delay);
    return () => window.clearTimeout(timer);
  }, [playing, data, index]);

  async function load(file: File | undefined): Promise<void> {
    const generation = ++loadGeneration.current;
    setPlaying(false); setData(undefined); setIndex(0); setError(""); setNativePixels(false);
    if (!file) return;
    try {
      if (file.size > 64 * 1024 * 1024) throw new Error("核查包超过 64 MB，请分段导出。");
      const text = await file.text();
      if (generation !== loadGeneration.current) return;
      const parsed = trackingReviewSchema.safeParse(JSON.parse(text));
      if (!parsed.success) throw new Error("核查包格式、帧对齐或观测状态不完整，请重新导出。");
      setData(parsed.data);
    } catch (cause) {
      if (generation !== loadGeneration.current) return;
      setError(cause instanceof Error ? cause.message : "无法读取核查包。");
    }
  }

  return <main className={styles.page}>
    <header>
      <p className={styles.eyebrow}>AI 超市 · 独立核查</p>
      <h1>行人追踪候选回放</h1>
      <p>选择本机导出的 review.json，逐帧核对原图、强弱观测、编号与业务事件。文件只在当前浏览器读取。</p>
      <label className={styles.file}>打开核查包<input type="file" accept=".json,application/json"
        onChange={(event) => { void load(event.target.files?.[0]); event.target.value = ""; }} /></label>
      {error && <p role="alert">{error}</p>}
    </header>
    {!current || !data ? <section className={styles.empty}>
      <h2>等待核查包</h2><p>使用候选引擎的隔离导出命令生成。此页面不连接摄像头或正式计量服务。</p>
    </section> : <>
      <section className={styles.meta}>
        <strong>{data.mode === "frozen" ? "冻结检测回放 · 未重新推理" : "录像重新推理"}</strong>
        <span>代码版本 {data.revision.slice(0, 12)}</span>
        <span>{data.channels[current.channel].label} · 源帧序号 {current.seq}</span>
        <span>{data.channels[current.channel].positionVerified ? "已配置位置核准区" : "位置未核准 · 空间计量不作有效零值"}</span>
      </section>
      <div className={styles.detail}>
        <span>源画幅 {data.channels[current.channel].sourceSize.join(" × ")} · 核查图 {current.imageSize.join(" × ")}
          {current.imageSize.every((size, axis) => size === data.channels[current.channel].sourceSize[axis])
            ? " · 原画幅" : " · 缩略图，不能用于高清细节验收"}</span>
        <button aria-pressed={nativePixels} onClick={() => { setPlaying(false); setNativePixels(!nativePixels); }}>
          {nativePixels ? "适应窗口" : "原像素查看"}</button>
      </div>
      <FrameView key={`${current.channel}:${index}:${current.tracking?.segment ?? "unavailable"}`} frame={current} nativePixels={nativePixels} />
      <nav className={styles.controls} aria-label="回放控制">
        <button onClick={() => { setPlaying(false); setIndex(Math.max(0, index - 1)); }} disabled={!index}>上一帧</button>
        <button onClick={() => {
          if (index === data.frames.length - 1) { setIndex(0); setPlaying(true); }
          else setPlaying(!playing);
        }}>
          {playing && index < data.frames.length - 1 ? "暂停" : "播放"}</button>
        <button onClick={() => { setPlaying(false); setIndex(Math.min(data.frames.length - 1, index + 1)); }}
          disabled={index === data.frames.length - 1}>下一帧</button>
        <input aria-label="帧位置" type="range" min={0} max={data.frames.length - 1} value={index}
          onChange={(event) => { setPlaying(false); setIndex(Number(event.target.value)); }} />
        <output>{index + 1} / {data.frames.length}</output>
      </nav>
      <section className={styles.meta}>
        <span>源 PTS {current.pts.num}/{current.pts.den} 秒</span>
        <span>强实测 {current.tracking?.observations.filter((o) => o.evidence === "strong").length ?? 0}</span>
        <span>弱实测 {current.tracking?.observations.filter((o) => o.evidence === "weak").length ?? 0}</span>
        <span>实线为强实测，虚线为弱实测；无实测不补框。</span>
      </section>
      <details><summary>跟踪段与本帧证据</summary><pre>{JSON.stringify(current.tracking ?? { status: current.status }, null, 2)}</pre></details>
      <section><h2>业务事件（当前时点附近）</h2>
        <p>事件来自同一次候选引擎回放的独立账本。框数量和换号次数不代表客流。</p>
        <pre>{JSON.stringify(data.events.filter((event) => Math.abs(event.at - current.at) <= 1), null, 2)}</pre>
      </section>
      <details><summary>完整业务汇总与缺测口径</summary><pre>{JSON.stringify(data.summary, null, 2)}</pre></details>
    </>}
  </main>;
}
