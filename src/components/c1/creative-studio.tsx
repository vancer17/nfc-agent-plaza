/** 商户内容工作台。复用广场导航和已授权素材，将预览、助手和当前作品的编辑状态放在同一屏。 */
"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft, ArrowUp, Check, ChevronRight, Clapperboard, Download, Film, FolderOpen, Import, LoaderCircle,
  PanelLeft, Plus, Sparkles, Square, Upload, X,
} from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type ReactElement } from "react";
import { uploadStudioFiles } from "@/components/a2/studio-media";
import type { A2Asset } from "@/domain/a2/model";
import { studioAssetLimit, studioPromptLimit, type StudioState } from "@/domain/c1/studio";
import { workspace } from "./navigation";
import { useStudioResource } from "./use-studio-resource";
import { useStudioSession } from "./use-studio-session";
import { aspect, clock, initialSelection, studioHref, studioMedia, studioUrl } from "./studio-view";
import { StudioMaterials } from "./studio-materials";
import { StudioPlayer } from "./studio-player";
import s from "./creative-studio.module.css";

/** 由经营入口筛选出的本店点位和可选的原片、作品。 */
interface Entry {
  shops: {name: string; cardId: string}[];
  cardId?: string;
  sessionId?: string;
  jobId?: string;
  back?: string;
}

/** 先验证门店。失效的卡或跨店会话不能自动降级为其他店的素材。 */
export function CreativeStudio(props: Entry): ReactElement {
  const {shops, cardId} = props;
  const valid = cardId && shops.some(/** 核对经营入口。 */ shop => shop.cardId === cardId);
  return <div className={s.frame}>
    {valid ? <LoadStudio {...props} cardId={cardId}/> : <section className={s.loading}>
      <Clapperboard/><h1>内容工作台</h1>
      {shops.length ? <><p>当前创作入口不可用，请重新选择门店。</p><Link href={workspace}>重新打开</Link></>
        : <><p>请先为营业中的门店开启碰卡出片。</p><Link href="/merchant/stores">前往门店管理</Link></>}
    </section>}
  </div>;
}

/** 初始化会话期间独立展示加载或重试，不把上一家店的数据带到下一家。 */
function LoadStudio(props: Entry & {cardId: string}): ReactElement {
  const {cardId, sessionId} = props;
  const {data, error, retry} = useStudioResource<StudioState>(studioUrl(cardId, sessionId));
  if (!data) return <section className={s.loading} role={error ? "alert" : "status"}>
    <Clapperboard/><h1>内容工作台</h1>
    {error ? <><p>{error}</p><button onClick={retry}>重新加载</button><Link href={workspace}>返回工作台</Link></>
      : <p>正在读取门店素材…</p>}
  </section>;
  return <EditingDesk {...props} initial={data}/>;
}

/** 预览不会改变本轮授权。只有点击发送，才将输入框的选择提交给创作助手。 */
function EditingDesk({cardId, shops, back, initial, jobId}: Entry & {cardId: string; initial: StudioState}): ReactElement {
  const router = useRouter();
  const {state, pending, issue, sending, submit} = useStudioSession(cardId, initial);
  const {session, sources, ready} = state;
  const [selected, setSelected] = useState(/** 恢复旧作品或勾选最近两条可用原片。 */ () => initialSelection(initial, jobId));
  const [files, setFiles] = useState<A2Asset[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const [prompt, setPrompt] = useState("");
  const [preview, setPreview] = useState<string | null>(null);
  const [panel, setPanel] = useState<"open" | "closed" | "auto">("auto");
  const [zoom, setZoom] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const exporting = useRef<HTMLDialogElement>(null);
  const library = useRef<HTMLElement>(null);
  const assets = studioMedia(state, files);
  const attachments = assets.filter(/** 仅展示用户已选的素材。 */ item => selected.includes(item.id));
  const version = session?.versions.at(-1);
  const active = assets.find(/** 区分原片预览和工作稿预览。 */ item => item.id === preview) ??
    (!version ? attachments[0] ?? session?.assets[0] : undefined);
  const media = active ?? version;
  const chosen = !!active && selected.includes(active.id);
  const used = new Set([...(session?.assets ?? []).map(/** 会话中已有的素材只计一次。 */ asset => asset.id), ...selected]);
  const canSend = !!prompt.trim() && !sending && !uploading && !pending && ready && used.size > 0;
  const latest = session?.turns.at(-1);
  const noSource = !!jobId && !session && !sources.some(/** 不将失效的原片替换为其他成片。 */ source => source.jobId === jobId);

  useEffect(/** 新消息或状态变化时显示最近回复，普通轮询不打断翻阅。 */ () => {
    if (messages.current) messages.current.scrollTop = messages.current.scrollHeight;
  }, [latest?.requestId, latest?.status, latest?.reply]);

  /** 窄屏素材为抽屉，选择后收起，不影响大屏固定三栏。 */
  function dismissDrawer(): void {
    if (library.current && getComputedStyle(library.current).position === "absolute") setPanel("auto");
  }

  /** 在素材区和输入框之间同步选择，复用已授权的会话素材。 */
  function toggle(id: string): void {
    if (!used.has(id) && used.size >= studioAssetLimit) {
      setError("每个作品最多使用 " + studioAssetLimit + " 份素材。");
      return;
    }
    setError("");
    setSelected(selected.includes(id) ? selected.filter(/** 从本轮移除。 */ item => item !== id) : [...selected, id]);
  }

  /** 上传仅使用经营内容身份，上传成功的文件可在本轮取消选择。 */
  async function importFiles(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const batch = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!batch.length) return;
    if (batch.length + used.size > studioAssetLimit) {
      setError("每个作品最多使用 " + studioAssetLimit + " 份素材，请减少选择。");
      return;
    }
    setError("");
    setUploading(true);
    dismissDrawer();
    try {
      const {failures} = await uploadStudioFiles(batch, /** 只把成功的素材带入输入框。 */ (asset): void => {
        setFiles(/** 会话前也可随时重新选取。 */ old => [...old, asset]);
        setSelected(/** 自动选中刚上传的文件。 */ old => [...old, asset.id]);
        setPreview(asset.id);
      }, "merchant");
      setError(failures.join(" "));
    } finally { setUploading(false); }
  }
  /** 打开系统文件选择器。 */
  function choose(): void { input.current?.click(); }

  /** 提交后清除本轮附件，历史素材由会话保留。 */
  async function send(): Promise<void> {
    if (!canSend) return;
    if (await submit({action: "create", prompt: prompt.trim(), assetIds: selected, baseVersion: session?.baseVersion ?? null})) {
      setPrompt("");
      setError("");
      setSelected([]);
      setPreview(null);
    }
  }
  /** 兼容输入法，Shift+Enter 换行。 */
  function key(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  }

  return <section className={s.studio} aria-label="内容工作台" data-panel={panel} data-zoom={zoom}
    onKeyDown={/** 关闭局部放大或浮层。 */ event => {
      if (event.key === "Escape") { setZoom(false); dismissDrawer(); }
    }}>
    <div className={s.bar}>
      {back && <Link href={back} title="返回碰卡出片" aria-label="返回碰卡出片"><ArrowLeft/></Link>}
      <button aria-label="切换素材区" title="切换素材区" onClick={/** 根据实际布局展开或折叠素材。 */ () => {
        setPanel(library.current?.offsetWidth ? "closed" : "open");
        setZoom(false);
      }}><PanelLeft/></button>
      <Link href={workspace + "?view=library&card=" + encodeURIComponent(cardId)} title="旧作品、母版和手动剪辑" className={s.crumb}>
        <FolderOpen/>项目库<ChevronRight/>
      </Link>
      <h1 title={session?.title}>{session?.title ?? "新建作品"}</h1>
      <select aria-label="选择门店" value={cardId} onChange={/** 切店只传新的入口，不继承作品和选择。 */ event =>
        router.push(studioHref(event.target.value))}>
        {shops.map(/** 同店只展示一次。 */ shop => <option key={shop.cardId} value={shop.cardId}>{shop.name}</option>)}
      </select>
      <span className={s.spacer}/>
      <button className={s.solid} disabled={!version} onClick={/** 导出目标固定为当前工作稿。 */ () => exporting.current?.showModal()}>
        <Upload/>导出
      </button>
    </div>
    <div className={s.desk}>
      <div className={s.workspace}>
        <button className={s.scrim} aria-label="关闭素材抽屉" onClick={dismissDrawer}/>
        <section ref={library} className={s.library} aria-label="本店素材">
          <div className={s.libHead}>
            <button aria-pressed="true" onClick={/** 回到素材首项。 */ () => library.current?.lastElementChild?.scrollTo(0, 0)}><FolderOpen/>素材</button>
            <button aria-label="收起素材区" onClick={/** 折叠素材区。 */ () => setPanel("closed")}><X/></button>
          </div>
          <StudioMaterials assets={assets} selected={selected} current={active?.id} sources={sources} upload={choose}
            loading={uploading || sending} toggle={toggle} preview={/** 预览原片不自动添加引用。 */ id => {
              setPreview(id); dismissDrawer();
            }}/>
        </section>
        {media ? <StudioPlayer key={media.url} media={media} zoomed={zoom} zoom={/** 放大只影响工作台内部。 */ () => setZoom(!zoom)}
          header={<>
            <strong><Clapperboard/>{active ? "原片预览" : "第 " + version?.version + " 版"}</strong>
            {active && version && <button className={s.secondary} onClick={/** 返回导出对应的稿件。 */ () => setPreview(null)}>
              <ArrowLeft/>回到作品
            </button>}
            {active && <button className={s.apply} disabled={uploading || sending} onClick={/** 引用播放器内的原片。 */ () => toggle(active.id)}>
              {chosen && <Check/>}{chosen ? "已引用" : "引用素材"}
            </button>}
          </>}/> : <section className={s.empty}>
            <Clapperboard/><h2>{assets.length ? "选择本次创作的素材" : "从照片或视频开始"}</h2>
            <p>{assets.length ? "在素材区点 + 引用，也可以导入新素材。" : "本店暂无可用的碰卡成片。"}</p>
            <button disabled={uploading} onClick={choose}><Import/>{uploading ? "正在导入…" : "导入素材"}</button>
          </section>}
      </div>
      <section className={s.copilot} aria-label="创作助手">
        <div className={s.agentHead}><Sparkles/>创作助手</div>
        <div className={s.dialog} ref={messages} role="log" aria-label="创作对话">
          {!latest && <div className={s.welcome}><Sparkles/><h2>想做一条什么样的视频？</h2>
            <p>{selected.length ? "告诉我用途或想突出什么，我会用选中的素材剪出第一版。" : "先选一段视频或上传照片，再告诉我你的想法。"}</p>
          </div>}
          {session?.turns.map(/** 仅显示服务端确认的任务和回复。 */ turn =>
            <div key={turn.requestId} className={s.turn}>
              <p className={s.ask}>{turn.prompt}</p>
              <div className={s.answer} data-failed={turn.status === "failed"}>
                {pending?.requestId === turn.requestId ? <LoaderCircle className={s.spin}/> : <Sparkles/>}
                {turn.reply || (turn.status === "queued" ? "等待开始…" : turn.status === "running" ? "正在创作…" : "")}
              </div>
            </div>)}
        </div>
        <div className={s.compose}>
          {(!ready || noSource || issue || error) && <div role="alert" className={s.issue}>
            {error || issue || (noSource ? "这条原片已不可用，请重新选择。" : "创作助手暂时离线，已有作品仍可查看和下载。")}
          </div>}
          <div className={s.box}>
            {attachments.length > 0 && <div className={s.chips}>
              {attachments.map(/** 每个附件都能单独移除。 */ item =>
                <button key={item.id} title={item.name} aria-label={"移除引用 " + item.name} disabled={uploading || sending}
                  onClick={/** 只改变本轮引用。 */ () => toggle(item.id)}><Film/><span>{item.name}</span><X/></button>)}
            </div>}
            <textarea rows={2} value={prompt} maxLength={studioPromptLimit} disabled={sending} onKeyDown={key}
              aria-label="向创作助手描述要求" placeholder={version ? "想怎么改？直接告诉我" : "描述你想要的视频"}
              onChange={/** 保留尚未提交的想法。 */ event => setPrompt(event.target.value)}/>
            <div className={s.actions}>
              <button disabled={uploading || sending} onClick={choose} aria-label="添加本地照片或视频" title="添加本地照片或视频"><Plus/></button>
              <span>{uploading ? "正在导入…" : version ? "接着第 " + version.version + " 版改" : "已选 " + selected.length + " 份素材"}</span>
              {pending ? <button className={s.go} disabled={sending} onClick={/** 停止真实任务。 */ () =>
                void submit({action: "stop", requestId: pending.requestId})} title="停止创作" aria-label="停止创作"><Square fill="currentColor"/></button>
              : <button className={s.go} onClick={send} disabled={!canSend} title="发送" aria-label="发送"><ArrowUp/></button>}
            </div>
          </div>
        </div>
      </section>
    </div>
    {version && <dialog ref={exporting} className={s.modal} aria-label="导出作品">
      <div><strong>导出第 {version.version} 版</strong><button aria-label="关闭" onClick={/** 退出下载确认。 */ () => exporting.current?.close()}><X/></button></div>
      <p>{session?.title}</p><p>{clock(version.durationMs)} · {aspect(version)} · {version.width} × {version.height}</p>
      <a className={s.solid} href={version.downloadUrl} download><Download/>下载 MP4</a>
    </dialog>}
    <input ref={input} hidden type="file" multiple aria-label="导入照片或视频" onChange={importFiles}
      accept="image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime"/>
  </section>;
}
