/** 在当前作品内选定主体和背景；模型处理生成私有派生片段，顾客可预览后采用。 */
"use client";
import { useContentFetch, useContentScope } from "./content-scope";
import { useCallback, useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import type { A2Asset } from "@/domain/a2/model";
import type { OccView } from "@/domain/a2/occ";
import type { A2GenerationPhoto } from "@/domain/a2/generation";
import { apiFailure } from "./occ-player";
import type { SubmitEdit } from "./occ-controls";
import ui from "./occ.module.css";
import s from "./studio.module.css";

type Clip = OccView["clips"][number];
export interface CutoutRequest {
  clipId: string;
  previewOnly?: boolean;
  subject: "people" | "product";
  background: { kind: "asset" | "merchant" | "color"; value: string };
}
interface Job {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed";
  asset?: A2Asset;
  error?: string;
}
interface Pending {
  id: string;
  clipId: string;
  assetId: string;
  startFrame: number;
  durationFrames: number;
  version: number;
  autoApply?: boolean;
}

export function OccBackground({
  recordId,
  cardId,
  project,
  clip,
  assets,
  privateIds,
  submit,
  editing,
  onAsset,
  request,
  onHandled,
}: {
  recordId: string;
  cardId: string;
  project: OccView;
  clip?: Clip;
  assets: A2Asset[];
  privateIds: Set<string>;
  submit: SubmitEdit;
  editing: boolean;
  onAsset: (asset: A2Asset) => void;
  request?: CutoutRequest;
  onHandled: () => void;
}) {
  const contentFetch = useContentFetch();
  const contentScope = useContentScope();
  const [subject, setSubject] = useState<CutoutRequest["subject"]>(request?.subject ?? "people");
  const [photos, setPhotos] = useState<A2GenerationPhoto[]>([]);
  const [kind, setKind] = useState<CutoutRequest["background"]["kind"]>(request?.background.kind ?? "color");
  const [bg, setBg] = useState(request?.background.value ?? "#e7ebef");
  const key = "a2:cutout:" + contentScope + ":" + recordId;
  const [pending, setPending] = useState<Pending | null>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(key) ?? "null");
    } catch {
      return null;
    }
  });
  const [job, setJob] = useState<Job | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pollRetry, setPollRetry] = useState(0);
  const [applied, setApplied] = useState(false);
  const submitted = useRef(false);
  const attempted = useRef<string | null>(null);
  const target = project.clips.find((item) => item.id === pending?.clipId);
  const compatible =
    !!target &&
    target.assetId === pending?.assetId &&
    target.sourceStartFrame === pending?.startFrame &&
    target.durationFrames === pending?.durationFrames;
  useEffect(() => {
    if (kind !== "merchant") return;
    const ctrl = new AbortController();
    void contentFetch("/api/a2/generations?cardId=" + encodeURIComponent(cardId), {
      signal: ctrl.signal,
      cache: "no-store",
    })
      .then(async (r) => {
        if (r.ok) {
          const data = await r.json();
          if (!ctrl.signal.aborted) setPhotos(data.merchantPhotos ?? []);
        }
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [cardId, kind, contentFetch]);
  useEffect(() => {
    if (!pending) return;
    const ctrl = new AbortController();
    let timeout: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const resp = await contentFetch("/api/a2/cutout?id=" + encodeURIComponent(pending.id), {
          signal: ctrl.signal,
          cache: "no-store",
        });
        if (!resp.ok) throw new Error(await apiFailure(resp));
        const next = (await resp.json()).job as Job;
        if (ctrl.signal.aborted) return;
        setJob(next);
        setError("");
        if (next.status === "queued" || next.status === "running")
          timeout = setTimeout(() => void poll(), 2200);
      } catch (err) {
        if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : "暂时无法读取背景处理进度");
      }
    };
    void poll();
    return () => {
      ctrl.abort();
      clearTimeout(timeout);
    };
  }, [pending, pollRetry, contentFetch]);
  async function start(next: CutoutRequest, autoApply = false) {
    const source = project.clips.find((c) => c.id === next.clipId);
    if (!source || source.kind !== "video") return;
    setBusy(true);
    setError("");
    setApplied(false);
    setPending(null);
    setJob(null);
    try {
      sessionStorage.removeItem(key);
    } catch {}
    try {
      const response = await contentFetch("/api/a2/cutout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cardId,
          sourceAssetId: source.assetId,
          startFrame: source.sourceStartFrame,
          durationFrames: source.durationFrames,
          subject: next.subject,
          background: next.background,
        }),
      });
      if (!response.ok) throw new Error(await apiFailure(response));
      const nextJob = (await response.json()).job as Job;
      const details = {
        id: nextJob.id,
        clipId: source.id,
        assetId: source.assetId,
        startFrame: source.sourceStartFrame,
        durationFrames: source.durationFrames,
        version: project.version,
        autoApply,
      };
      setPending(details);
      setJob(nextJob);
      try {
        sessionStorage.setItem(key, JSON.stringify(details));
      } catch {}
    } catch (err) {
      setError(err instanceof Error ? err.message : "背景处理未启动。");
    } finally {
      setBusy(false);
    }
  }
  // AI 返回的素材和片段 ID 仍由服务端按本设备、本店及真实可用范围校验。
  useEffect(() => {
    if (!request) {
      submitted.current = false;
      return;
    }
    if (submitted.current) return;
    submitted.current = true;
    setSubject(request.subject);
    setKind(request.background.kind);
    setBg(request.background.value);
    void start(request, !request.previewOnly);
    onHandled();
    // 请求由父组件的一次性执行结果触发，普通工程刷新不重发模型推理。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  const applyResult = useCallback(async () => {
    if (!job?.asset || !target || !compatible) return;
    onAsset(job.asset);
    const saved = await submit(
      [{ type: "clip.replace", id: target.id, assetId: job.asset.id, resetSource: true }],
      "已替换背景，可撤销。",
    );
    if (saved) {
      setApplied(true);
      try {
        sessionStorage.removeItem(key);
      } catch {}
    }
  }, [job, target, compatible, key, onAsset, submit]);

  useEffect(() => {
    if (
      !pending?.autoApply ||
      job?.status !== "succeeded" ||
      job.id !== pending.id ||
      !job.asset ||
      applied ||
      editing
    )
      return;
    if (project.version !== pending.version || !compatible || attempted.current === job.id) return;
    // The server also checks this version, so a concurrently edited project cannot be overwritten.
    attempted.current = job.id;
    void applyResult();
  }, [pending, job, applied, editing, project.version, compatible, applyResult]);

  const working = busy || (!!pending && (!job || job.status === "queued" || job.status === "running"));
  return (
    <div className={ui.toolPane}>
      {clip && (
        <>
          <h3 className={ui.groupTitle}>画布背景</h3>
          <div className={ui.segment}>
            {(["original", "blur"] as const).map((value) => (
              <button
                type="button"
                className={s.button}
                key={value}
                aria-pressed={clip.background === value}
                onClick={() =>
                  void submit(
                    [{ type: "clip.background", id: clip.id, background: value }],
                    "已更新画布背景。",
                  )
                }
              >
                {value === "original" ? "原画布" : "同源模糊铺底"}
              </button>
            ))}
          </div>
          <p className={ui.note}>模糊铺底适合有留白的片段。可在片段设置中选择「完整显示」。</p>
        </>
      )}
      <h3 className={ui.groupTitle}>替换实景背景</h3>
      {clip?.kind === "video" && privateIds.has(clip.assetId) ? (
        <fieldset className={ui.formArea} disabled={working}>
          <div className={ui.twoCol}>
            <label className={s.fieldSmall}>
              保留主体
              <select value={subject} onChange={(e) => setSubject(e.target.value as typeof subject)}>
                <option value="people">人物</option>
                <option value="product">商品、作品或实物主体</option>
              </select>
            </label>
            <label className={s.fieldSmall}>
              背景来源
              <select
                value={kind}
                onChange={(e) => {
                  const k = e.target.value as typeof kind;
                  setKind(k);
                  setBg(k === "color" ? "#e7ebef" : "");
                }}
              >
                <option value="color">纯色</option>
                <option value="asset">素材库图片</option>
                <option value="merchant">门店授权图片</option>
              </select>
            </label>
          </div>
          {kind === "color" ? (
            <label className={s.fieldSmall}>
              背景颜色
              <input type="color" value={bg} onChange={(e) => setBg(e.target.value)} />
            </label>
          ) : (
            <label className={s.fieldSmall}>
              背景图片
              <select value={bg} onChange={(e) => setBg(e.target.value)}>
                <option value="">选择图片</option>
                {(kind === "asset" ? assets.filter((a) => a.kind === "image") : photos).map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            type="button"
            className={s.button}
            disabled={!bg}
            onClick={() => void start({ clipId: clip.id, subject, background: { kind, value: bg } })}
          >
            生成换背景片段
          </button>
          {subject === "product" && (
            <p className={ui.note}>适合主体清晰的商品、作品或现场实物。多个突出主体可能一起保留。</p>
          )}
        </fieldset>
      ) : (
        <p className={ui.note}>请选择上传或 AI 生成的视频片段，以保留主体并替换实景背景。</p>
      )}
      {working && !error && (
        <p className={s.notice} role="status">
          <LoaderCircle size={14} className={ui.spin} />{" "}
          {job?.status === "running" ? "正在提取主体并合成背景…" : "已加入背景处理队列…"}{" "}
          {pending?.autoApply ? "作品未变动时将自动替换，可撤销。" : "完成后可预览并采用。"}{" "}
          可离开此页，稍后从私人素材库查看结果。
        </p>
      )}
      {job?.status === "failed" && (
        <p className={s.error} role="alert">
          {job.error || "本段背景处理失败，可更换主体或素材重试。"}
        </p>
      )}
      {error && (
        <p className={s.error} role="alert">
          {error}{" "}
          {pending && (
            <button type="button" className={s.button} onClick={() => setPollRetry((n) => n + 1)}>
              重新读取
            </button>
          )}
        </p>
      )}
      {job?.status === "succeeded" && job.asset && (
        <div className={ui.proof}>
          <video controls playsInline preload="metadata" src={job.asset.url} aria-label="换背景结果预览" />
          {applied && target?.assetId === job.asset.id ? (
            <p className={s.notice}>换背景片段已应用。</p>
          ) : (
            <>
              <button
                type="button"
                className={s.primary}
                disabled={!compatible}
                onClick={() => void applyResult()}
              >
                将结果用于原片段
              </button>
              {pending?.autoApply && compatible && project.version !== pending.version && (
                <p className={ui.note}>处理期间作品已有修改；请预览后决定是否使用这段新素材。</p>
              )}
              {!compatible && (
                <p className={ui.note}>原片段已被删除、替换或裁剪。该结果可从私人素材库重新选用。</p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
