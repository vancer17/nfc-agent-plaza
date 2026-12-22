/** 只读标线。正式规则按机位版本加载，显式选取的草稿额外按任务持续复核。 */
"use client";

import { useContext, useEffect, useState, type JSX } from "react";
import { z } from "zod";
import type { Point } from "@/domain/calibration";
import { overlayResponse, type MonitorChannel, type MonitorOverlay } from "@/domain/monitor";
import { polygonSide } from "./calibration/door-workflow";
import type { InlineTask } from "./monitor-header";
import { PreviewContext } from "./preview-activity";
import styles from "./rule-layer.module.css";

/** 只携带工作台会话内的草稿定位信息，版本绑定取自原任务定格。 */
export interface DraftTarget extends InlineTask {
  revision: number;
  version: string;
}

/** 每个播放器只有一份规则，低帧率回退及兼容流探测都复用它。 */
interface Source {
  shopId: string;
  channel: MonitorChannel;
  lines?: "brief" | "detail";
  draft?: DraftTarget;
  onDismissDraft?: () => void;
  onExpired: () => void;
}

/** 身份和版本标签也用于渲染阶段检查，防止上一帧在切换时带上旧标线。 */
export interface Rules {
  shop: string;
  id: string;
  data: MonitorOverlay;
  draft?: DraftTarget;
  submitted?: boolean;
}

const draftResponse = z.object({ data: overlayResponse.extend({ submitted: z.boolean() }) });

/** 只在入场、恢复可见、选择其他版本时重新读正式几何。任务撤权清草稿，不中断普通预览。 */
export function useRules({ shopId: shop, channel, lines, draft, onDismissDraft, onExpired }: Source): Rules | undefined {
  const { id, version } = channel;
  const enabled = !!lines && channel.online;
  const activity = useContext(PreviewContext);
  const [loaded, setLoaded] = useState<Rules>();
  useEffect(/** 目录、任务代次或可见性变化时即取消旧代次请求。 */ () => {
    if (!enabled) return;
    let controller: AbortController | undefined;
    let timer: number;
    /** 公开规则无任务信息。草稿只发往受保护的同源标定入口。 */
    async function read(signal: AbortSignal): Promise<void> {
      const options: RequestInit = {
        cache: "no-store", redirect: "error", headers: activity?.headers,
        signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
      };
      try {
        const response = draft
          ? await fetch("/api/monitor/calibration", {
            ...options, method: "POST", headers: { ...activity?.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ op: "overlay", shop, task: draft.task, version: draft.revision }),
          })
          : await fetch("/api/monitor/overlay?" + new URLSearchParams({ shop, channel: id, version }), options);
        if (signal.aborted) return;
        if (response.status === 401) return onExpired();
        if (!response.ok) throw new Error("无法读取标线");
        const result: unknown = await response.json();
        if (signal.aborted) return;
        const pending = draft ? draftResponse.parse(result).data : undefined;
        const data = pending ?? overlayResponse.parse(result);
        if (data.version !== version) throw new Error("标线版本已变化");
        setLoaded({ shop, id, data, draft, submitted: pending?.submitted });
        if (draft) timer = window.setTimeout(/** 确认任务未撤销或被新草稿替换。 */ (): void => { void read(signal); }, 2000);
      } catch {
        if (signal.aborted) return;
        setLoaded(undefined);
        if (draft) onDismissDraft?.();
      }
    }
    /** 不在后台保存草稿坐标或继续复核任务。 */
    function stop(): void {
      controller?.abort();
      window.clearTimeout(timer);
      setLoaded(undefined);
    }
    /** 回到前台时仅允许当前目录已核实的窗口取标线。 */
    function start(): void {
      controller = new AbortController();
      void read(controller.signal);
    }
    const unsubscribe = activity?.subscribe(/** 副本与画面在同一次隐藏中清除。 */ (phase): void => {
      if (phase === "visible") start();
      else stop();
    });
    if (!activity) start();
    return /** 换路和关闭标线后不接受迟到响应。 */ (): void => {
      unsubscribe?.();
      stop();
    };
  }, [activity, draft, enabled, id, onDismissDraft, onExpired, shop, version]);
  return enabled && loaded?.shop === shop && loaded.id === id && loaded.data.version === version &&
    loaded.draft === draft ? loaded : undefined;
}

/** 无业务填充，草稿未闭合的两点仅画一段线。 */
function Outline({ points, color }: { points: Point[]; color: string }): JSX.Element | null {
  if (points.length < 2) return null;
  const Tag = points.length === 2 ? "polyline" : "polygon";
  return <Tag points={points.join(" ")} stroke={color} vectorEffect="non-scaling-stroke" />;
}

/** 文字与轮廓共享归一化画幅，不随画面分辨率缩放字号。 */
function Label({ points, name }: { points: Point[]; name: string }): JSX.Element | null {
  if (points.length < 3) return null;
  let x = 0, y = 0;
  for (const point of points) { x += point[0]; y += point[1]; }
  return <span className={styles.label} style={{ left: x * 100 / points.length + "%", top: y * 100 / points.length + "%" }}>
    {name}
  </span>;
}

/** 箭头以实际画幅像素计算门线法向，由门内外确认区核对进店方向。 */
function Entry({ door, aspect }: { door: NonNullable<MonitorOverlay["door"]>; aspect: number }): JSX.Element | null {
  const { line, inside, outside } = door;
  if (line.length !== 2) return null;
  const side = polygonSide(line, inside);
  if (!side || polygonSide(line, outside) !== -side) return null;
  const [a, b] = line;
  const angle = Math.atan2(side * (b[0] - a[0]) * aspect, side * (a[1] - b[1]));
  return <svg className={styles.direction} viewBox="0 0 44 22" aria-label="进店方向"
    style={{ left: (a[0] + b[0]) * 50 + "%", top: (a[1] + b[1]) * 50 + "%",
      transform: "translate(-50%, -50%) rotate(" + angle + "rad)" }}>
    <path d="M2 11H42M33 3L42 11L33 19" stroke="white" strokeWidth="2.5" fill="none" strokeLinejoin="round" />
  </svg>;
}

/** 画布只覆盖原图。小窗与热力图不显示辅助区和长名称。 */
export function RuleLayer({ rules, aspect, detail }: {
  rules: Rules; aspect: number; detail: boolean;
}): JSX.Element {
  const { data: { door, zones }, draft, submitted } = rules;
  return <div className={styles.layer} data-draft={!!draft}>
    <svg className={styles.lines} viewBox="0 0 1 1" preserveAspectRatio="none" fill="none"
      aria-label={draft ? "草稿标线" : "已生效标线"} strokeWidth={2} strokeDasharray={draft ? "7 5" : undefined}>
      {zones.map(/** 每个统计区独立显示，不合并重叠处。 */ (zone): JSX.Element =>
        <Outline key={zone.key} points={zone.polygon} color="#cc9aff" />)}
      {door && <>
        {detail && <g className={styles.auxiliary}>
          <Outline points={door.outside} color="#50c1ff" />
          <Outline points={door.inside} color="#48ecc2" />
        </g>}
        <Outline points={door.line} color="#ffd24a" />
      </>}
    </svg>
    {door && <Entry door={door} aspect={aspect} />}
    {detail && <>
      {door && <><Label points={door.outside} name="门外" /><Label points={door.inside} name="门内" /></>}
      {zones.map(/** 分区名称缺省时按标定顺序展示。 */ (zone, index): JSX.Element =>
        <Label key={zone.key} points={zone.polygon} name={zone.name || "分区 " + (index + 1)} />)}
    </>}
    {draft && <span role="status" className={styles.draft}>草稿 v{draft.revision} · {submitted && "待核准，"}未生效</span>}
  </div>;
}
