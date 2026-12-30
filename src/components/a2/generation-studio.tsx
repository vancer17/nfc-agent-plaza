/** 生成与记录共用入口的内容范围，深链只恢复当前账号或顾客会话的同店任务。 */
"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronRight, Clapperboard, Download, Film, FolderOpen, LoaderCircle, Plus, Scissors, Video } from "lucide-react";
import { a2LibraryHref, a2ProjectHref, videoHref, type Surface } from "@/components/c1/navigation";
import type { A2Asset } from "@/domain/a2/model";
import type { A2GenerationJob } from "@/domain/a2/generation";
import { createAnonymousId } from "@/lib/anonymous-id";
import { GenerationForm, type GenerationInput, type GenerationLogo, type GenerationPhoto } from "./generation-form";
import { ReviewPlan, SavedPlan } from "./generation-plan";
import { useContentFetch, useContentScope } from "./content-scope";
import type { UploadResult } from "./studio-media";
import shared from "./studio.module.css";
import styles from "./generation.module.css";

interface GenerationList {
  jobs: A2GenerationJob[];
  merchantPhotos: GenerationPhoto[];
  logos: GenerationLogo[];
}
interface Props {
  surface: Surface;
  cardId: string;
  merchantId: string;
  merchantName: string;
  initialJobId?: string;
  basePath?: string;
  returnShop?: string;
  ready: boolean;
  assets: A2Asset[];
  works: Set<string>;
  onUpload: (files: File[]) => Promise<UploadResult>;
  onFinish: () => void;
}
const labels: Record<A2GenerationJob["status"], string> = {
  queued: "等待开始", planning: "正在编写分镜", review: "分镜待确认",
  rendering: "视频模型正在生成画面", finalizing: "正在制作成片", succeeded: "短片已完成", failed: "此次生成未完成",
};

function inProgress(job: A2GenerationJob) {
  return ["queued", "planning", "rendering", "finalizing"].includes(job.status);
}

/** 区分原任务可恢复的暂停与已经确认的生成失败。 */
function statusLabel(job: A2GenerationJob): string {
  return job.canResume ? "出片已暂停" : labels[job.status];
}

/** 保留 HTTP 状态，匿名会话结束时停止重试而不是继续重连旧任务。 */
class GenerationRequestError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

function sessionExpired(error: unknown): boolean {
  return error instanceof GenerationRequestError && error.status === 401;
}

/** 读取分镜和任务 API 响应。只有明确拒绝的新建请求才能提示尚未建单。 */
async function readJson<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => null);
  if (response.status === 503 && data?.code === "generation_not_ready") {
    throw new GenerationRequestError(response.status,
      (typeof data.error === "string" ? data.error : "短片生成暂时不可用。") + "尚未创建任务，已保留你的创作内容。");
  }
  if (!response.ok || !data) throw new GenerationRequestError(response.status, data?.error || "暂时无法获取出片任务，请稍后重试。");
  return data as T;
}

function dateOf(job: A2GenerationJob) {
  return new Date(job.createdAt).toLocaleString("zh-CN", {month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"});
}

function referenceLabel(job: A2GenerationJob) {
  if (job.referenceCount === undefined) return "";
  return job.referenceCount ? " · 参考素材生成（" + job.referenceCount + " 张）" : " · AI 创意生成（无参考图）";
}

function JobSteps({job}: {job: A2GenerationJob}) {
  const steps = ["任务已提交", "规划分镜", "生成画面", "制作成片"];
  const stage = {queued:0, planning:1, review:1, rendering:2, finalizing:3, succeeded:4, failed:-1}[job.status];
  return <ol className={styles.steps} aria-label="任务进度">
    {steps.map((label, n) => <li key={label} data-complete={n < stage} aria-current={n === stage ? "step" : undefined}>
      <span>{n < stage ? <Check size={12}/> : n + 1}</span>{label}</li>)}
  </ol>;
}

/** 经营端将成片作为原片带入创作台，顾客仍需原手动工程。 */
function EditorLink({job, cardId, works, surface, basePath, returnShop}: Pick<Props, "cardId" | "works" | "surface" | "basePath" | "returnShop"> & {job: A2GenerationJob}): React.JSX.Element | null {
  const scope = useContentScope();
  if (!job.workId) return null;
  if (scope === "customer" && !works.has(job.workId)) return <small className={styles.hint}>剪辑项目已移除，仍可下载原片。</small>;
  return <Link className={shared.button} href={a2ProjectHref(surface, cardId, job.workId, job.id, basePath, returnShop, scope)}>
    <Scissors size={15}/>{scope === "merchant" ? "去内容工作台创作" : surface === "tap" ? "继续剪辑" : "去 C1 继续剪辑"}</Link>;
}

/** 所有获取、提交、轮询及往返链接使用同一范围，避免出片后在另一套资料库找不到原片。 */
export function GenerationStudio({ surface, cardId, merchantId, merchantName, initialJobId, basePath, returnShop, ready, assets, works, onUpload, onFinish }: Props): React.JSX.Element {
  const scope = useContentScope();
  const contentFetch = useContentFetch();
  const [catalog, setCatalog] = useState<GenerationList | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [retryJob, setRetryJob] = useState<A2GenerationJob>();
  const [tab, setTab] = useState<"create" | "history">("create");
  const [listError, setListError] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [pollError, setPollError] = useState("");
  const [sessionEnded, setSessionEnded] = useState(false);
  const submitting = useRef<symbol | null>(null);
  const lastSubmission = useRef<{ signature: string; id: string } | null>(null);
  const active = catalog?.jobs.find(job => job.id === selectedId);
  const pollingId = !sessionEnded && tab === "create" && active && inProgress(active) ? active.id : null;

  // 离开后任务仍可在服务端完成，旧请求不能再接管新页面或另一点位的地址。
  useEffect(() => () => { submitting.current = null; }, [cardId]);

  useEffect(() => {
    if (!ready || sessionEnded) return;
    const controller = new AbortController();
    const options = {cache:"no-store" as const, signal: controller.signal};
    async function load() {
      try {
        const data = await readJson<GenerationList>(await contentFetch("/api/a2/generations?cardId=" + encodeURIComponent(cardId), options));
        let picked = initialJobId ? data.jobs.find(j => j.id === initialJobId) : data.jobs.find(j => inProgress(j) || j.status === "review");
        let problem = "";
        if (initialJobId && !picked) {
          const response = await contentFetch("/api/a2/generations/" + encodeURIComponent(initialJobId) + "?cardId=" + encodeURIComponent(cardId), options);
          if (response.ok) {
            const {job} = await readJson<{job: A2GenerationJob}>(response);
            // 当前入口 cardId 已随请求交给服务端校验同店；任务保留最初创建它的卡号。
            if (job?.id === initialJobId) { picked = job; data.jobs.push(job); }
          } else if (response.status === 401) throw new GenerationRequestError(401, "本次匿名会话已结束。");
          else if (response.status >= 500) throw new Error("暂时无法读取指定短片，请重新读取。");
          if (!picked) problem = "本店找不到这条生成记录。可在「我的成片」查看其他任务。";
        }
        if (controller.signal.aborted) return;
        setCatalog(data); setSelectedId(picked?.id ?? null); setError(problem); setListError("");
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (sessionExpired(failure)) { setSessionEnded(true); return; }
        setListError(failure instanceof Error ? failure.message : "暂时无法读取生成记录。");
      }
    }
    void load();
    return () => controller.abort();
  }, [ready, cardId, initialJobId, attempt, sessionEnded, contentFetch]);

  useEffect(() => {
    if (!pollingId) return;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const { job } = await readJson<{ job: A2GenerationJob }>(await contentFetch("/api/a2/generations/" + encodeURIComponent(pollingId!) + "?cardId=" + encodeURIComponent(cardId),
          { cache: "no-store", signal: controller.signal }));
        if (controller.signal.aborted) return;
        setCatalog(old => old && { ...old, jobs: old.jobs.map(item => item.id === job.id ? job : item) });
        setPollError("");
        if (job.status === "succeeded") onFinish();
        if (!inProgress(job)) return;
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (sessionExpired(failure)) { setSessionEnded(true); setPollError(""); return; }
        setPollError("暂时无法更新进度，稍后会自动重连。");
      }
      timeout = setTimeout(() => void poll(), 3500);
    }
    timeout = setTimeout(() => void poll(), 900);
    return () => { controller.abort(); clearTimeout(timeout); };
  }, [pollingId, cardId, onFinish, contentFetch]);

  useEffect(() => {
    if (!ready || tab !== "history" || sessionEnded) return;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout>;
    let checked: Set<string> | undefined;
    async function refreshHistory() {
      try {
        const data = await readJson<GenerationList>(await contentFetch("/api/a2/generations?cardId=" + encodeURIComponent(cardId),
          {cache:"no-store", signal:controller.signal}));
        if (controller.signal.aborted) return;
        const finished = data.jobs.filter(j => j.status === "succeeded").map(j => j.id);
        if (!checked || finished.some(id => !checked!.has(id))) onFinish();
        checked = new Set(finished);
        setCatalog(old => {
          const pinned = old?.jobs.find(j => j.id === selectedId);
          return pinned && !data.jobs.some(j => j.id === pinned.id) ? {...data, jobs:[...data.jobs,pinned]} : data;
        });
        setPollError("");
        if (!data.jobs.some(inProgress)) return;
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (sessionExpired(failure)) { setSessionEnded(true); setPollError(""); return; }
        setPollError("暂时无法更新记录，稍后会自动重连。");
      }
      timeout = setTimeout(() => void refreshHistory(), 5000);
    }
    void refreshHistory();
    return () => {controller.abort(); clearTimeout(timeout);};
  }, [ready, tab, cardId, selectedId, onFinish, sessionEnded, contentFetch]);

  function show(id: string | null) {
    setRetryJob(!id && active?.status === "failed" ? active : undefined);
    setTab("create"); setSelectedId(id); setError(""); setPollError("");
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("job", id); else url.searchParams.delete("job");
    window.history.replaceState(null, "", url);
  }

  async function send(url: string, data: object) {
    if (submitting.current || sessionEnded) return;
    const request = Symbol();
    const entry = window.location.pathname + window.location.search;
    submitting.current = request; setBusy(true); setError("");
    try {
      const { job } = await readJson<{ job: A2GenerationJob }>(await contentFetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
      }));
      if (request !== submitting.current || entry !== window.location.pathname + window.location.search) return;
      setCatalog(old => old && { ...old, jobs: [job, ...old.jobs.filter(item => item.id !== job.id)] });
      show(job.id); lastSubmission.current = null;
      if (job.status === "succeeded") onFinish();
    } catch (failure) {
      if (request !== submitting.current || entry !== window.location.pathname + window.location.search) return;
      if (sessionExpired(failure)) { setSessionEnded(true); return; }
      setError(failure instanceof Error ? failure.message : "请求未完成，请重新提交。");
    } finally {
      if (request === submitting.current) { submitting.current = null; setBusy(false); }
    }
  }

  function start(input: GenerationInput) {
    const signature = JSON.stringify(input);
    if (lastSubmission.current?.signature !== signature) lastSubmission.current = { signature, id: createAnonymousId() };
    void send("/api/a2/generations", { ...input, cardId, requestId: lastSubmission.current.id });
  }

  if (sessionEnded) return <section aria-label={surface === "tap" ? "AI 帮我出片" : "碰卡出片工作区"} className={styles.workspace}>
    <div className={styles.empty} role="alert"><h2>{scope === "merchant" ? "登录已过期" : "本次匿名会话已结束"}</h2>
      <p>已停止更新这次任务。重新打开入口后，可以开始新的创作。</p>
      <a className={shared.primary} href={videoHref(surface, cardId, undefined, basePath, returnShop, scope)}>重新打开入口</a>
    </div>
  </section>;

  return <section aria-label={surface === "tap" ? "AI 帮我出片" : "碰卡出片工作区"} className={styles.workspace}>
    <div className={styles.topbar}>
      <nav aria-label="出片导航" className={styles.tabs}>
        <button type="button" aria-current={tab === "create" ? "page" : undefined} onClick={() => setTab("create")}><Clapperboard size={16}/>AI 帮我出片</button>
        <button type="button" aria-current={tab === "history" ? "page" : undefined} onClick={() => setTab("history")}><FolderOpen size={16}/>我的成片</button>
      </nav>
      <Link className={styles.shortcut} href={a2LibraryHref(surface, cardId, basePath, returnShop, active?.id, scope)}>
        <Scissors size={15}/>打开剪辑台<ChevronRight size={13}/></Link>
    </div>
    {listError ? <p className={shared.error} role="alert">{listError} <button className={shared.button} type="button"
      onClick={() => setAttempt(n => n + 1)}>重新读取</button></p> : !catalog && <p role="status" className={styles.hint}>正在读取素材和生成记录…</p>}
    {error && active && <p role="alert" className={shared.error}>{error}</p>}
    {catalog && !active && <div hidden={tab !== "create"}>
      <GenerationForm merchantId={merchantId} merchantName={merchantName} assets={assets} photos={catalog.merchantPhotos} logos={catalog.logos}
        retryJob={retryJob} busy={busy} submitError={error} onUpload={onUpload} onStart={start}/>
    </div>}
    {tab === "create" && active && <article className={styles.result}>
      <div className={styles.resultHeading}>
        <div><small className={styles.hint}>{dateOf(active)} · {merchantName}{referenceLabel(active)}</small>
          <h2 role="status">{inProgress(active) ? <LoaderCircle className={styles.spinner} size={20}/> :
            active.status === "succeeded" ? <Check size={20}/> : <Film size={20}/>} {statusLabel(active)}</h2></div>
        <button type="button" className={shared.button} disabled={busy} onClick={() => show(null)}>
          <Plus size={16}/>{active.status === "failed" && !active.canResume ? "调整后再拍" : "创作另一条"}</button>
      </div>
      {active.status !== "failed" && <JobSteps job={active}/>}
      {inProgress(active) && <p className={styles.hint}>{active.error ?
        active.error + "系统会自动重试。" : "可以离开此页，稍后从「我的成片」查看进度。"}</p>}
      {pollError && <p className={shared.notice} role="status">{pollError}</p>}
      {active.status === "failed" && <><p className={shared.error} role="alert">{active.error || "生成任务未完成，可调整拍摄想法后再试。"}</p>
        {active.canResume && <button type="button" className={shared.primary} disabled={busy}
          onClick={/** 恢复原任务，不新建项目。 */ (): void => {
            void send("/api/a2/generations/" + active.id + "?cardId=" + encodeURIComponent(cardId), {resume:true});
          }}>继续原任务</button>}
        {active.canRecoverOutput && <button type="button" className={shared.primary} disabled={busy}
          onClick={() => void send("/api/a2/generations/" + active.id + "?cardId=" + encodeURIComponent(cardId), {retryOutput:true})}><Download size={16}/>重新取回成片</button>}</>}
      <div className={active.status === "succeeded" && active.asset ? styles.delivery : undefined}>
        {active.status === "succeeded" && active.asset &&
          <div className={styles.screen}><video className={styles.film} key={active.asset.id} controls playsInline preload="metadata"
            src={active.asset.url} aria-label="我生成的短片"/></div>}
        <div className={styles.summary}>
          {(active.autoCreative || active.intent) && <div><h3>本次创作</h3><p className={styles.brief}>{active.autoCreative ? "AI 自由发挥" : active.intent}</p></div>}
          {active.status === "review" && <ReviewPlan key={active.id} initial={active.plan || ""} busy={busy}
            onConfirm={plan => void send("/api/a2/generations/" + active.id + "?cardId=" + encodeURIComponent(cardId), {plan})}/>}
          {active.status === "succeeded" && active.asset && <div className={shared.line}>
            <a className={shared.primary} href={active.asset.url} download={merchantName + "-到店短片.mp4"}><Download size={16}/>下载 MP4</a>
            <EditorLink surface={surface} basePath={basePath} returnShop={returnShop} job={active} cardId={cardId} works={works}/></div>}
          {active.plan && active.status !== "review" && <SavedPlan plan={active.plan}/>}
        </div>
      </div>
    </article>}
    {catalog && tab === "history" && <section className={styles.recordPanel} aria-label="生成记录">
      <div className={styles.resultHeading}><h2>我的成片</h2><small className={styles.hint}>本店 · {catalog.jobs.length} 条记录</small></div>
      {pollError && <p className={shared.notice} role="status">{pollError}</p>}
      {catalog.jobs.length === 0 ? <div className={styles.empty}><Video size={28}/><h3>还没有生成记录</h3>
        <button type="button" className={shared.button} onClick={() => show(null)}><ArrowLeft size={15}/>去创作第一条</button></div> :
        <ul className={styles.recordList}>{catalog.jobs.map(job => <li key={job.id}>
          <div className={styles.recordText}><strong>{job.autoCreative ? "AI 自由发挥" : job.intent.split("\n").filter(Boolean).at(-1) || "到店短片"}</strong>
            <small>{dateOf(job)} · {statusLabel(job)}{referenceLabel(job)}</small></div>
          <div className={shared.actions}><button className={shared.button} type="button" disabled={busy} onClick={() => show(job.id)}>
            {job.status === "succeeded" ? "查看成片" : "查看任务"}<ChevronRight size={14}/></button>
            {job.status === "succeeded" && <EditorLink surface={surface} basePath={basePath} returnShop={returnShop} job={job} cardId={cardId} works={works}/>}</div>
        </li>)}</ul>}
    </section>}
  </section>;
}
