/** 商户内容工作台。复用广场导航和已授权素材，将预览、助手和当前作品的编辑状态放在同一屏。 */
"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft, ArrowUp, Check, ChevronDown, ChevronRight, CircleCheck, History, Play, Clapperboard, Download, Film, FolderOpen, Import, LoaderCircle,
  AudioLines, PanelLeft, Plus, Scissors, Sparkles, Square, Upload, X,
} from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type ReactElement } from "react";
import { uploadStudioFiles } from "@/components/a2/studio-media";
import type { A2Asset } from "@/domain/a2/model";
import { studioAssetLimit, studioPromptLimit, type StudioAction, type StudioGenerated, type StudioTurn, type StudioReference, type StudioState } from "@/domain/c1/studio";
import { workspace } from "./navigation";
import { useStudioResource } from "./use-studio-resource";
import { useStudioSession } from "./use-studio-session";
import { aspect, clock, effectLabel, initialSelection, referenceName, studioHref, studioMedia, studioUrl } from "./studio-view";
import { ChargeReview, GeneratedMaterials, GeneratedPreview } from "./studio-generation";
import { StudioHistory, StudioVersions } from "./studio-history";
import { StudioMaterials } from "./studio-materials";
import { StudioPlayer } from "./studio-player";
import { StudioReply } from "./studio-reply";
import { PublicationDialog } from "./studio-publication";
import { StudioLines } from "./studio-lines";
import { StudioVariants } from "./studio-variants";
import { StudioSoundPanel } from "./studio-sound";
import s from "./creative-studio.module.css";

/** 由经营入口筛选出的本店点位和可选的原片、作品。 */
interface Entry {
  shops: {name: string; cardId: string}[];
  cardId?: string;
  sessionId?: string;
  jobId?: string;
  back?: string;
}

/** 生成素材只在持有它的版本内可选，原片按所属素材库身份读取。 */
type Preview = {source: string} | {candidate: string} | {version: number; generated: string};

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
  const {state, pending, issue, sending, submit, addMusic} = useStudioSession(cardId, initial);
  const {session, sources} = state;
  const ready = state.ready && state.capabilities?.assistant !== false;
  const [selected, setSelected] = useState(/** 只有出片入口明确带入的原片会自动勾选。 */ () => initialSelection(initial, jobId));
  const [files, setFiles] = useState<A2Asset[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const [prompt, setPrompt] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [onlySelected, setOnlySelected] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [panel, setPanel] = useState<"open" | "closed" | "auto">("auto");
  const [history, setHistory] = useState(false);
  const [watch, setWatch] = useState<{version: number; atMs?: number}>();
  const [transcript, setTranscript] = useState<number>();
  const [candidate, setCandidate] = useState<string>();
  const [quotation, setQuotation] = useState<StudioReference>();
  const composer = useRef<HTMLTextAreaElement>(null);
  const [zoom, setZoom] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const exporting = useRef<HTMLDialogElement>(null);
  const [audition, setAudition] = useState<string>();
  const playback = useRef<() => number | undefined>(null);
  const [publishing, setPublishing] = useState<{version:number; atMs?:number}>();
  const [tool, setTool] = useState<"lines" | "sound" | "variants">();
  const library = useRef<HTMLElement>(null);
  const assets = studioMedia(state, files);
  const byId = new Map(assets.map(/** 按选择顺序而非素材入库顺序显示引用。 */ item => [item.id, item]));
  const attachments = selected.flatMap(/** 避免将来源库里的其余文件纳入本轮。 */ id => byId.get(id) ?? []);
  const newest = session?.versions.at(-1);
  // 新稿到达后仍保持用户等待期间主动切换的版本。
  const chosenVersion = watch?.version ?? session?.baseVersion;
  const version = session?.versions.find(/** 恢复上次继续创作的版本。 */ item => item.version === chosenVersion) ?? newest;
  const publication = session?.versions.find(/** 新稿抵达不会改变已打开的发布目标。 */ item => item.version === publishing?.version);
  const reference = !onlySelected && version && quotation?.version === version.version ? quotation : undefined;
  const canAttach = !onlySelected && version && !version.subtitles.length && !!version.transcript?.length;
  const transcriptVersion = canAttach && transcript === version.version ? transcript : undefined;
  const effect = reference && effectLabel(version, reference.id);
  const different = !!version && version.version !== session?.baseVersion;
  const locked = !!pending || sending;
  const gate = pending?.status === "confirming" ? pending : undefined;
  const offers = session?.turns.flatMap(/** 候选独立于当前预览的成片版本。 */ turn => turn.candidates ?? []) ?? [];
  const picked = !onlySelected && !readOnly && candidate
    ? offers.find(/** 轮询后只保留仍获授权的资料。 */ item => item.id === candidate) : undefined;
  const generated = preview && "candidate" in preview
    ? offers.find(/** 按当前作品中的实际回执预览。 */ item => item.id === preview.candidate)
    : preview && "generated" in preview && preview.version === version?.version
    ? version.generated?.find(/** 同一标识在不同版本的内容可能不同。 */ item => item.id === preview.generated) : undefined;
  const offeredMusic = generated?.kind === "music"
    ? session?.music?.find(/** 已生成的曲目必须同时存在于本作品的曲库。 */ song => song.id === "music_" + generated.id.slice(2))
    : undefined;
  const active = assets.find(/** 区分原片预览和工作稿预览。 */ item => preview && "source" in preview && item.id === preview.source) ??
    (!version ? attachments[0] ?? session?.assets[0] : undefined);
  const mix = session?.mix?.version === version?.version ? session?.mix : undefined;
  const listening = tool === "sound" && !!mix && audition === mix.url && !generated && !active;
  const media = active ?? (listening && version ? {...version,url:mix.url} : version);
  const chosen = !!active && selected.includes(active.id);
  const used = new Set([...(session?.assets ?? []).map(/** 会话中已有的素材只计一次。 */ asset => asset.id), ...selected]);
  const latest = session?.turns.at(-1);
  const noSource = !!jobId && !session && !selected.length && !sources.some(/** 不将失效的原片替换为其他成片。 */ source => source.jobId === jobId);
  const canSend = !!prompt.trim() && !locked && !uploading && ready && (readOnly || (onlySelected && attachments.length > 0) ||
    (!noSource && (!version || (version.editable && !different))));

  useEffect(/** 新消息或状态变化时显示最近回复，普通轮询不打断翻阅。 */ () => {
    pinned.current = true;
    if (messages.current) messages.current.scrollTop = messages.current.scrollHeight;
  }, [latest?.requestId, latest?.status, latest?.reply, tool]);

  useEffect(/** 引用附件、收起面板或调整浏览器大小时，保持最近一轮可见。 */ () => {
    const element = messages.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(/** 用户正在翻阅旧消息时保留当前位置。 */ () => {
      if (pinned.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return /** 释放当前会话的尺寸观察。 */ () => observer.disconnect();
  }, [tool]);

  /** 窄屏素材为抽屉，选择后收起，不影响大屏固定三栏。 */
  function dismissDrawer(): void {
    if (library.current && getComputedStyle(library.current).position === "absolute") setPanel("auto");
  }

  /** 从对话或左侧选稿。切换镜头上下文时清除上一稿的局部引用。 */
  function view(number: number, atMs?: number): void {
    setTool(undefined);
    setWatch({version: number, atMs});
    setTranscript(undefined);
    setPreview(null);
    setQuotation(undefined);
    setCandidate(undefined);
    setZoom(false);
    dismissDrawer();
  }
  /** 预填建议方便继续补充，明确的讨论请求不会进入剪辑或报价。 */
  function suggest(text: string, discuss = true): void {
    if (discuss) setCandidate(undefined);
    setReadOnly(discuss);
    setPrompt(text);
    composer.current?.focus({preventScroll:true});
  }
  /** 沿用刚才点评的对象，用户已手动改选的片段和附件优先。 */
  function applySuggestion(turn: StudioTurn): void {
    if (!picked && !reference && turn.reference?.version === version?.version) setQuotation(turn.reference);
    if (!selected.length) setSelected(turn.assetIds.filter(/** 不恢复已撤权的附件。 */ id => byId.has(id)));
    suggest("按刚才的建议改一版。", false);
  }
  /** 封面只能使用打开时正在观看的同一版画面，不能带入原片或其他版本的播放位置。 */
  function prepare(number: number): void {
    const atMs = playback.current?.();
    setPublishing({version:number, atMs:!active && !generated && version?.version === number ? atMs : undefined});
  }
  /** 复用单一播放器切换混音与本版，保持同一时间点，等待用户播放。 */
  function compare(enable:boolean): void {
    if (!version || enable === listening) return;
    setWatch({version:version.version,atMs:playback.current?.()});
    setAudition(enable ? mix?.url : undefined);
  }
  /** 显式编辑不带入对话框中尚未发送的附件。识别保留在工具内，实际改稿后返回助手。 */
  async function applyEdit(edit: Pick<Extract<StudioAction,{action:"create"}>,"speech"|"sound"|"musicPreview"|"soundPreview">, text:string): Promise<void> {
    if (!version || !session) return;
    const identify = edit.speech?.action === "transcribe";
    const review = identify && edit.speech?.action === "transcribe" && edit.speech.cloud;
    const accepted = await submit({action:"create", baseVersion:session.baseVersion, previewVersion:version.version,
      assetIds:[], ...edit, prompt:text, readOnly:identify || undefined});
    if (accepted && !edit.soundPreview && (!identify || review)) {
      setTool(undefined);
      setWatch(/** 不打断用户主动切换的其他版本。 */ current => current === watch ? undefined : current);
      setQuotation(undefined);
    }
  }
  /** 查看、从旧稿继续与采用分别独立，不通过切换预览隐式写入。 */
  async function change(action: "branch" | "adopt"): Promise<void> {
    if (version && await submit({action, version: version.version})) {
      setError("");
      setPreview(null);
      if (action === "adopt") setQuotation(undefined);
    }
  }
  /** 点击成片片段后直接在右侧输入框内描述修改。 */
  function quote(item: StudioReference): void {
    setTool(undefined);
    setOnlySelected(false);
    setCandidate(undefined);
    setQuotation(item);
    composer.current?.focus({preventScroll:true});
  }

  /** 助手等待报价时只允许用户显式确认或放弃，切换预览并不会提交。 */
  async function decide(action: "approve" | "decline"): Promise<void> {
    if (!gate?.quote) return;
    if (await submit({action, requestId: gate.requestId, quoteId: gate.quote.id})) {
      setError("");
      if (action === "approve") setPreview(null);
    }
  }

  /** 复用原授权的素材和已选范围。新稿使用当前基础版，原版的局部引用不能移植到另一版。 */
  async function resume(turn: StudioTurn): Promise<void> {
    if (!turn.recovery || !session || locked || different) return;
    const accepted = await submit({action:"create",prompt:turn.prompt,baseVersion:session.baseVersion,
      previewVersion:turn.onlySelected ? undefined : session.baseVersion ?? undefined,
      reference:turn.reference?.version === session.baseVersion ? turn.reference : undefined,
      assetIds:turn.assetIds,onlySelected:turn.onlySelected,resumeAssetId:turn.recovery.id});
    if (accepted) {
      setWatch(/** 等待期间手动切换版本时保留选择。 */ current => current === watch ? undefined : current);
      setPreview(null);
    }
  }

  /** 预览当前版本附带的生成素材，切换后关闭窄屏抽屉。 */
  function playGenerated(item: StudioGenerated): void {
    if (!version) return;
    setTool(undefined);
    setPreview({version: version.version, generated: item.id});
    dismissDrawer();
  }

  /** 在素材区和输入框之间同步选择，复用已授权的会话素材。 */
  function toggle(id: string): void {
    if (!used.has(id) && used.size >= studioAssetLimit) {
      setError("每个作品最多使用 " + studioAssetLimit + " 份素材。");
      return;
    }
    setError("");
    if (selected.length === 1 && selected[0] === id) setOnlySelected(false);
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
        setTool(undefined);
        setFiles(/** 会话前也可随时重新选取。 */ old => [...old, asset]);
        setSelected(/** 自动选中刚上传的文件。 */ old => [...old, asset.id]);
        setPreview({source: asset.id});
      }, "merchant");
      setError(failures.join(" "));
    } finally { setUploading(false); }
  }
  /** 打开系统文件选择器。 */
  function choose(): void { input.current?.click(); }

  /** 提交后清除本轮附件，历史素材由会话保留。 */
  async function send(): Promise<void> {
    if (!canSend) return;
    if (await submit({action: "create", prompt: prompt.trim(), assetIds: selected, reference, transcriptVersion, candidateId:picked?.id,
      readOnly: readOnly || undefined, onlySelected: onlySelected || undefined,
      previewVersion: onlySelected ? undefined : version?.version, baseVersion: session?.baseVersion ?? null})) {
      setPrompt("");
      setReadOnly(false);
      setOnlySelected(false);
      setError("");
      setSelected([]);
      setTranscript(undefined);
      if (!readOnly) setWatch(/** 提交时若已切到另一版，保留该选择。 */ current => current === watch ? undefined : current);
      setQuotation(undefined);
      setCandidate(undefined);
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
      <h1 className={s.crumb}>内容工作台<ChevronRight/></h1>
      <strong className={s.title} title={session?.title}>{session?.title ?? "新建作品"}</strong>
      <select aria-label="选择门店" value={cardId} onChange={/** 切店只传新的入口，不继承作品和选择。 */ event =>
        router.push(studioHref(event.target.value))}>
        {shops.map(/** 同店只展示一次。 */ shop => <option key={shop.cardId} value={shop.cardId}>{shop.name}</option>)}
      </select>
      <span className={s.spacer}/>
      <Link href={workspace + "?view=library&card=" + encodeURIComponent(cardId)} title="旧作品、母版和手动剪辑"
        className={s.projects} aria-label="项目库"><FolderOpen/><span>项目库</span></Link>
      {session?.adoptedVersion && <span className={s.adopted}><CircleCheck/>已采用第 {session.adoptedVersion} 版</span>}
      <button className={s.export} aria-label="导出" title="导出 MP4" disabled={!version || listening}
        onClick={/** 导出目标固定为当前工作稿。 */ () => exporting.current?.showModal()}>
        <Upload/><span>导出</span>
      </button>
      <button className={s.solid} disabled={!version || listening}
        onClick={/** 预览与采用相互独立。 */ () => { if (version) prepare(version.version); }}>准备发布</button>
    </div>
    <div className={s.desk} onPlayCapture={/** 播放视频时停止单独试听的配乐，避免双重背景音。 */ event => {
      if (event.target instanceof HTMLVideoElement) event.currentTarget.querySelector("audio")?.pause();
    }}>
      <div className={s.workspace}>
        <button className={s.scrim} aria-label="关闭素材抽屉" onClick={dismissDrawer}/>
        <section ref={library} className={s.library} aria-label="本店素材">
          <div className={s.libHead}>
            <button aria-pressed={!history} onClick={/** 切换回素材。 */ () => setHistory(false)}><FolderOpen/>素材</button>
            <button aria-pressed={history} onClick={/** 在同一栏查看版本。 */ () => setHistory(true)}><History/>版本</button>
            <button aria-label="收起素材区" onClick={/** 折叠素材区。 */ () => setPanel("closed")}><X/></button>
          </div>
          {history ? <StudioVersions session={session} current={active ? undefined : version?.version} view={view}/>
          : <StudioMaterials assets={assets} selected={selected} current={active?.id} sources={sources} version={version}
            shopPhotos={state.shopPhotos} music={session?.music} upload={choose}
            loading={uploading} locked={sending || !!gate} toggle={toggle} preview={/** 预览原片不自动添加引用。 */ id => {
              setTool(undefined); setPreview({source:id}); dismissDrawer();
            }}>
              {!!version?.generated?.length && <GeneratedMaterials items={version.generated}
                active={generated?.id} preview={playGenerated}/>}
            </StudioMaterials>}
        </section>
        {generated ? <GeneratedPreview key={generated.url} item={generated} editable={(!version || version.editable) && !gate}
          applyMusic={offeredMusic && version && !locked && !different ? () => {
            const prior = version.sound;
            setPreview(null);
            void applyEdit({sound:{denoise:false,normalize:false,duck:false,...prior,
              musicId:offeredMusic.id,offsetMs:undefined,volume:prior?.volume || 25}},
            "使用这首配乐，保留画面、字幕和独立配音。");
          } : undefined}
          back={/** 返回成片继续预览。 */ () => setPreview(null)}
          quote={/** 将当前版本的生成素材插入输入框。 */ () => {
            if (preview && "candidate" in preview) {
              setQuotation(undefined);
              setReadOnly(false);
              setOnlySelected(false);
              setCandidate(generated.id);
              composer.current?.focus({preventScroll:true});
            } else if (version) quote({kind:"generated", id:generated.id, version:version.version});
            setPreview(null);
          }}/>
          : media ? <StudioPlayer key={media.url} capture={playback} quote={quote} reference={reference} media={media} position={watch} zoomed={zoom} zoom={/** 放大只影响工作台内部。 */ () => setZoom(!zoom)}
          tools={<>
            <button aria-pressed={tool === "lines"} disabled={locked}
              onClick={/** 打开字幕轨或转写入口。 */ () => setTool(tool === "lines" ? undefined : "lines")}><Scissors/>按句剪辑</button>
            <button aria-pressed={tool === "sound"} disabled={locked}
              onClick={/** 独立调节原声和配乐。 */ () => {
                setAudition(undefined);
                setTool(tool === "sound" ? undefined : "sound");
              }}><AudioLines/>声音</button>
            {version?.editable && <button aria-pressed={tool === "variants"} disabled={locked} title="多稿、画幅与本店风格"
              onClick={/** 同稿多版和本店样式在助手位置打开。 */ () => setTool(tool === "variants" ? undefined : "variants")}>多稿</button>}
          </>}
          header={<>
            {active ? <strong><Clapperboard/>原片预览</strong> : listening ? <strong><AudioLines/>混音试听 · 未保存</strong> : version && <>
              <button className={s.watch} title="切换版本" onClick={/** 打开历史版本入口。 */ () => {
                setZoom(false); setHistory(true); setPanel("open");
              }}><Clapperboard/>第 {version.version} 版<ChevronDown/></button>
              <button className={s.apply} disabled={locked || version.version === session?.adoptedVersion}
                onClick={/** 仅显式操作才覆盖默认稿。 */ () => void change("adopt")}>
                {version.version === session?.adoptedVersion ? "已采用" : "采用这版"}
              </button>
            </>}
            {active && version && <button className={s.secondary} onClick={/** 返回导出对应的稿件。 */ () => setPreview(null)}>
              <ArrowLeft/>回到作品
            </button>}
            {active && <button className={s.apply} disabled={uploading || sending || !!gate} onClick={/** 引用播放器内的原片。 */ () => toggle(active.id)}>
              {chosen && <Check/>}{chosen ? "已引用" : "引用素材"}
            </button>}
          </>}/> : <section className={s.empty}>
            <Clapperboard/><h2>从一个想法或一段素材开始</h2>
            <p>可以先聊创意、写脚本，想剪片时再选素材。</p>
            <button disabled={uploading} onClick={choose}><Import/>{uploading ? "正在导入…" : "导入素材"}</button>
          </section>}
      </div>
      <section className={s.copilot} aria-label="创作助手">
        {tool === "variants" && version && session ? <StudioVariants key={version.version} version={version} brands={state.brands ?? []}
          photos={state.shopPhotos ?? []} submit={submit} ready={state.ready} assistant={ready} different={different} locked={locked} issue={issue}
          branch={/** 以当前预览版制作新候选，需要手动切换基础。 */ () => void change("branch")}
          close={/** 回到创作对话，保持当前预览。 */ () => setTool(undefined)}/>
        : tool === "lines" && version && session ? <StudioLines key={version.version} version={version} turns={session.turns}
          cloud={state.capabilities?.cloudSpeech} local={state.capabilities?.localSpeech} ready={state.ready} locked={locked} different={different} issue={issue}
          close={/** 不提交草稿，返回助手。 */ () => setTool(undefined)}
          seek={/** 回看语句定位到对应的成片画面。 */ atMs => setWatch({version:version.version,atMs})}
          branch={/** 明确选择旧稿为编辑基础。 */ () => void change("branch")}
          run={/** 只提交相应的语音任务。 */ (speech,text) => void applyEdit({speech},text)}/>
          : tool === "sound" && version && session ? <StudioSoundPanel key={version.version} version={version}
            generateMusic={state.capabilities?.generation?.includes("music") ?
              text => void applyEdit({musicPreview:true},text) : undefined}
            music={session.music ?? []} card={cardId} session={session.id} added={addMusic}
            ready={state.ready} locked={locked} different={different}
            issue={issue || (latest?.soundPreview && latest.status === "failed" && !mix ? latest.reply : "")}
            close={/** 结束试听并保留作品中的配乐。 */ () => setTool(undefined)}
            mix={mix} listening={listening} compare={compare}
            preview={/** 混音试听只产生对照文件，保留当前创作基础。 */ sound =>
              void applyEdit({sound,soundPreview:true},"试听选定的混音设置。")}
            pause={/** 试听配乐时停止视频。 */ () => playback.current?.()}
            branch={/** 明确选择旧稿为混音基础。 */ () => void change("branch")}
            apply={/** 服务器根据本版所有独立轨道混音。 */ sound => void applyEdit({sound},"按选定的声音设置生成新版本，保留画面和字幕。")}/> : <>
        <div className={s.agentHead}><Sparkles/>创作助手<span className={s.spacer}/><StudioHistory state={state} card={cardId} locked={locked}/></div>
        <div className={s.dialog} ref={messages} role="log" aria-label="创作对话"
          onScroll={/** 记录用户是否停留在最新一条消息。 */ event => {
            const box = event.currentTarget;
            pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 12;
          }}>
          {!latest && <div className={s.welcome}><Sparkles/><h2>今天想创作什么？</h2>
            <p>{selected.length ? "我可以先看选中的素材给建议，也可以直接剪出第一版。" : "告诉我想发什么、给谁看，我们一起想想怎么拍。"}</p>
          </div>}
          {session?.turns.map(/** 仅显示服务端确认的任务和回复。 */ turn =>
            <div key={turn.requestId} className={s.turn}>
              <p className={s.ask}>
                {turn.readOnly && <small>{turn.previewVersion ? "只讨论 · 第 " + turn.previewVersion + " 版" : "只讨论"}</small>}
                {turn.batch && <small>第 {turn.baseVersion} 版的候选 {turn.batch.ordinal} / {turn.batch.count}</small>}
                {turn.transcriptVersion && <small>第 {turn.transcriptVersion} 版口播稿</small>}
                {turn.onlySelected && <small>仅本轮素材</small>}
                {turn.assetIds.length > 0 && <small>{turn.assetIds.map(/** 与助手收到的顺序保持一致。 */ id =>
                  byId.get(id)?.name ?? "已移除的素材").join(" · ")}</small>}
                {turn.reference && <small>{referenceName(turn.reference, session.versions)}</small>}
                {turn.prompt}
              </p>
              <div className={s.answer} data-failed={turn.status === "failed"}>
                {!gate && pending?.requestId === turn.requestId ? <LoaderCircle className={s.spin}/> : <Sparkles/>}
                <StudioReply turn={turn} versions={session.versions} view={view}/>
                {turn.recovery && <div className={s.recovery}>
                  {turn.recovery.asset && <>
                    <a href={turn.recovery.asset.url} target="_blank" rel="noopener noreferrer">预览已保存的{turn.recovery.asset.name}</a>
                    <a href={turn.recovery.asset.url} download={turn.recovery.asset.name}>下载素材</a>
                  </>}
                  <button disabled={locked || different || !ready}
                    onClick={/** 查询已有任务或复用已有文件，不重新付费生成。 */ () => void resume(turn)}>
                    {turn.recovery.asset ? "复用素材重新剪辑" : "查询原任务并继续"}</button>
                  <small>{different ? "先选择要继续剪辑的版本。" : "沿用原要求，不重新付费生成素材。"}</small>
                </div>}
                {turn.publication && turn.previewVersion && <button onClick={/** 从生成建议返回当时的版本。 */ () => {
                  if (turn.previewVersion) prepare(turn.previewVersion);
                }}>查看第 {turn.previewVersion} 版发布建议</button>}
                {turn === latest && turn.readOnly && !turn.publish && !turn.speech && turn.status === "completed" && turn.previewVersion === version?.version &&
                  version?.editable && !different && !prompt && !onlySelected && !uploading && <button className={s.revise}
                    onClick={/** 用户仍可在发送前限定要应用的建议。 */ () => applySuggestion(turn)}>
                    按建议改一版</button>}
                {turn.candidates?.map(/** 未入片的候选也可在主播放器中查看，点击本身不应用到成片。 */ item =>
                  <button key={item.id} title={item.name} onClick={/** 切换预览，不提交新指令。 */ () => {
                    setTool(undefined); setPreview({candidate:item.id}); dismissDrawer();
                  }}><Play/><span>{item.kind === "music" || item.kind === "effect" || item.kind === "voice" ? "试听" : "预览"} · {item.name}</span></button>)}
                {turn.version === version?.version && version?.generated?.filter(/** 新候选入口不在同一轮重复展示。 */ item =>
                  !turn.candidates?.some(/** 稳定素材编号。 */ c => c.id === item.id)).map(/** 窄屏不必展开素材栏也能试听或查看。 */ item =>
                  <button key={item.id} title={item.name} onClick={/** 切换当前播放器。 */ () => playGenerated(item)}>
                    <Play/><span>{item.kind === "voice" || item.kind === "effect" ? "试听" : "预览"} · {item.name}</span>
                  </button>)}
                {turn.version !== null && turn.version !== version?.version &&
                  <button onClick={/** 便于从某次回复直接定位当时的成片。 */ () => {
                    if (turn.version !== null) view(turn.version);
                  }}><Play/>第 {turn.version} 版</button>}
              </div>
            </div>)}
        </div>
        <div className={s.compose}>
          {(!ready || noSource || issue || error) && <div role="alert" className={s.issue}>
            {error || issue || (noSource ? "这条原片已不可用，请重新选择。" : state.ready ?
              "云端助手未配置，仍可本地编辑和导出。" : "创作助手暂时离线，已有作品仍可查看和下载。")}
          </div>}
          {gate ? <ChargeReview turn={gate} sending={sending} ready={ready} decide={decide}/>
          : <>
            {!prompt && !readOnly && !picked && !locked && <div className={s.quick}>
              <button onClick={/** 不指定素材也可讨论拍法。 */ () => suggest("我想给门店拍一条短片，先帮我想两个方向。")}>先聊创意</button>
              {(version || selected.length > 0) && <button onClick={/** 指向当前工作稿或用户明确选中的原片。 */ () =>
                suggest(version && !onlySelected ? "看看这版哪里可以改进，先别剪。" : "看看选中的素材，给我一些改进建议，先别剪。")}>只点评</button>}
            </div>}
            <div className={s.box}>
            {(attachments.length > 0 || reference || picked || readOnly || transcriptVersion) && <div className={s.chips}>
              {transcriptVersion && <button aria-label="移除口播稿" disabled={sending}
                onClick={/** 取消本轮对转写内容的使用。 */ () => setTranscript(undefined)}>
                <AudioLines/><span>发送第 {transcriptVersion} 版口播稿给模型</span><X/></button>}
              {readOnly && <button aria-label="取消只讨论" disabled={sending}
                onClick={/** 保留用户已经编辑过的指令。 */ () => setReadOnly(false)}>只讨论，不改片<X/></button>}
              {picked && <button aria-label="移除候选引用" disabled={sending}
                onClick={/** 取消本轮引用，不删除候选。 */ () => setCandidate(undefined)}>
                <Film/><span>{picked.name}</span><X/>
              </button>}
              {reference && <button aria-label="清除片段引用" disabled={sending}
                onClick={/** 重新针对整片提出要求。 */ () => setQuotation(undefined)}>
                <Film/><span>{referenceName(reference, session?.versions ?? [])}</span><X/>
              </button>}
              {attachments.map(/** 每个附件都能单独移除。 */ item =>
                <button key={item.id} title={item.name} aria-label={"移除引用 " + item.name} disabled={uploading || sending}
                  onClick={/** 只改变本轮引用。 */ () => toggle(item.id)}><Film/><span>{item.name}</span><X/></button>)}
              {attachments.length > 0 && !!session?.assets.length && <button aria-pressed={onlySelected} disabled={sending}
                onClick={/** 只用本轮附件时清除对历史成片的片段引用。 */ () => {
                  setOnlySelected(!onlySelected);
                  setTranscript(undefined);
                  setQuotation(undefined);
                  setCandidate(undefined);
                }}>{onlySelected && <Check/>}只用所选</button>}
            </div>}
            <textarea ref={composer} rows={2} value={prompt} maxLength={studioPromptLimit} disabled={sending} onKeyDown={key}
              aria-label="向创作助手描述要求" placeholder={readOnly ? "想讨论什么？" : effect ? "想调整还是撤掉这里的效果？" : picked ? "想怎么修改或使用这份素材？" : reference ? "想把这里改成什么样？" : version ? "想怎么改？直接告诉我" : "聊聊你的想法，或描述想要的视频"}
              onChange={/** 保留尚未提交的想法。 */ event => setPrompt(event.target.value)}/>
            <div className={s.actions}>
              <button disabled={uploading || sending} onClick={choose} aria-label="添加本地照片或视频" title="添加本地照片或视频"><Plus/></button>
              {canAttach && !transcriptVersion && <button className={s.attach} disabled={sending}
                onClick={/** 只在这一次发送中带入正在看的那一版。 */ () => {
                  setTranscript(version.version);
                  composer.current?.focus({preventScroll:true});
                }}>附口播稿</button>}
              {uploading ? <span>正在导入…</span> : onlySelected ? <span>仅本轮素材</span>
                : !version ? <span>已选 {selected.length + (picked ? 1 : 0)} 份素材</span>
                : readOnly ? <span>讨论第 {version.version} 版</span>
                : !version.editable ? <span>这版可点评或导出</span>
                : different ? <button className={s.branch} disabled={locked}
                  onClick={/** 继续旧稿不会改变已采用稿。 */ () => void change("branch")}>从第 {version.version} 版继续</button>
                : <span>接着第 {version.version} 版改</span>}
              {pending ? <button className={s.go} disabled={sending} onClick={/** 停止真实任务。 */ () =>
                void submit({action:"stop",requestId:pending.batch?.requestId ?? pending.requestId})}
                  title={pending.batch ? "停止本批剩余创作" : "停止创作"} aria-label={pending.batch ? "停止本批剩余创作" : "停止创作"}><Square fill="currentColor"/></button>
              : <button className={s.go} onClick={send} disabled={!canSend} title="发送" aria-label="发送"><ArrowUp/></button>}
            </div>
          </div></>}
        </div>
        </>}
      </section>
    </div>
    {version && <dialog ref={exporting} className={s.modal} aria-label="导出作品">
      <div><strong>导出第 {version.version} 版</strong><button aria-label="关闭" onClick={/** 退出下载确认。 */ () => exporting.current?.close()}><X/></button></div>
      <p>{session?.title}</p><p>{clock(version.durationMs)} · {aspect(version)} · {version.width} × {version.height}</p>
      <a className={s.solid} href={version.downloadUrl} download><Download/>下载 MP4</a>
    </dialog>}
    {publication && session && <PublicationDialog key={publication.version} version={publication} atMs={publishing?.atMs}
      card={cardId} session={session.id} turns={session.turns} issue={issue} ready={ready} busy={locked}
      close={/** 不改变选中的成片。 */ () => setPublishing(undefined)}
      generate={/** 发布建议是只读任务，不带入输入框未提交的创意与附件。 */ () => void submit({
        action:"create", readOnly:true, publish:true, prompt:"为第 " + publication.version + " 版准备封面、标题、小红书和朋友圈文案。",
        previewVersion:publication.version, baseVersion:session.baseVersion, assetIds:[],
      })}/>}
    <input ref={input} hidden type="file" multiple aria-label="导入照片或视频" onChange={importFiles}
      accept="image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime"/>
  </section>;
}
