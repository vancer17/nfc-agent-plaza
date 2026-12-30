/** 内容库保留旧工程、模板与手动编辑；仅经营端提供回到本店创作桌的入口。 */
"use client";
import { ContentScopeProvider } from "@/components/a2/content-scope";
import { locationScope, workspace } from "./navigation";
import { studioHref } from "./studio-view";
import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, ArrowRight, ChevronRight, Clapperboard, Film, FolderOpen, ImagePlay, Layers, Plus, Search, SlidersHorizontal, Sparkles, X } from "lucide-react";
import type { C1Project, C1ProjectIndex } from "@/domain/c1/projects";
import { libraryHref, listProjectHref, newProjectHref, videoHref, type StudioLocation } from "./navigation";
import { useStudioResource } from "./use-studio-resource";
import ui from "./workspace.module.css";

type Launch = "blank" | "library";

function modified(date: string) {
  const d = new Date(date);
  return Number.isNaN(d.getTime()) ? "更新日期未知" : new Intl.DateTimeFormat("zh-CN", {year:"numeric", month:"2-digit", day:"2-digit", timeZone:"Asia/Shanghai"}).format(d);
}

function RecordRow({item, place, href, customer}: {item: C1Project; place?: string; href: string; customer?: boolean}) {
  const isTemplate = item.kind === "template";
  const Icon = isTemplate ? Layers : item.sourceJobId ? Sparkles : Film;
  return <li>
    <Link className={ui.row} href={href}>
      <span className={isTemplate ? ui.thumbTemplate : item.sourceJobId ? ui.thumbAi : ui.thumbManual}><Icon size={23}/></span>
      <span className={ui.recordText}>
        <strong>{item.name}</strong>
        <span>{place && <>{place} <span aria-hidden="true">·</span> </>}更新于 {modified(item.updatedAt)}</span>
      </span>
      <span className={ui.source}>{isTemplate ? "剪辑母版" : item.sourceJobId ? customer ? "AI 生成" : "碰卡出片" : "手动剪辑"}</span>
      <ChevronRight size={17} className={ui.forward}/>
    </Link>
  </li>;
}

type LibraryProps = {location: StudioLocation; fromA2: boolean};
export function ProjectLibrary(props: LibraryProps) {
  return <ContentScopeProvider key={locationScope(props.location)} scope={locationScope(props.location)}><ProjectLibraryContent {...props}/></ContentScopeProvider>;
}

function ProjectLibraryContent({location, fromA2}: LibraryProps) {
  const {card, surface} = location;
  const Heading = surface === "tap" ? "h2" : "h1";
  const merchant = locationScope(location) === "merchant";
  const {data, error, retry} = useStudioResource<C1ProjectIndex>("/api/a2/projects" + (card ? "?cardId=" + encodeURIComponent(card) : ""));
  const router = useRouter();
  const [kind, setKind] = useState<"work" | "template">("work");
  const [source, setSource] = useState("");
  const [search, setSearch] = useState("");
  const [launch, setLaunch] = useState<Launch>("blank");
  const chooser = useRef<HTMLDialogElement>(null);
  const points = data?.cards ?? [];
  const place = points.find(p => p.cardId === card);
  const returnCard = location.returnCard ?? card;
  const fromTap = fromA2 && !!returnCard;
  const projects = data?.projects ?? [];
  const typed = projects.filter(p => p.kind === kind);
  const filtered = typed.filter(p => p.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()) &&
    (kind === "template" || !source || (source === "a2" ? !!p.sourceJobId : !p.sourceJobId)));

  function start(mode: Launch) {
    const point = place ?? (points.length === 1 ? points[0] : undefined);
    if (point) { router.push(newProjectHref(location, point.cardId, mode, fromTap)); return; }
    setLaunch(mode);
    chooser.current?.showModal();
  }

  return <div className={ui.container}>
    <div className={ui.intro}>
      <div>
        {(surface === "tap" || fromTap) && returnCard && <Link href={videoHref(surface, returnCard, location.returnJob, location.basePath, location.returnShop)} className={ui.back}><ArrowLeft size={15}/>{surface === "tap" ? "返回 AI 帮我出片" : "返回碰卡出片"}</Link>}
        <Heading>{surface === "tap" ? "我的剪辑" : "内容工作台"}</Heading>
        <p>{surface === "tap" ? "继续编辑本次作品，或从自己的照片和视频开始剪辑。" : merchant ? (place ? place.name + "的门店作品与共享母版" : "管理门店作品与共享母版，可在不同设备继续编辑。") : (place ? place.name + "的本次创作" : "查看本次匿名会话的作品，继续编辑或下载成片。")}</p>
      </div>
      <div className={ui.launch}>
        {merchant && <Link className={ui.secondary} href={card ? studioHref(card) : workspace}><Sparkles size={17}/>对话创作</Link>}
        <button type="button" className={ui.secondary} disabled={!points.length} onClick={() => start("library")}><ImagePlay size={17}/>样片与素材</button>
        <button type="button" className={ui.primary} disabled={!points.length} onClick={() => start("blank")}><Plus size={18}/>新建剪辑项目</button>
      </div>
    </div>
    <section className={ui.library} aria-label={merchant ? "门店内容库" : "本次创作"}>
      <div className={ui.libraryHead}>
        <div className={ui.tabs} aria-label="项目类型">
          <button type="button" aria-pressed={kind === "work"} onClick={() => setKind("work")}><Clapperboard size={17}/>{merchant ? "门店作品" : "本次作品"}<span>{projects.filter(p => p.kind === "work").length}</span></button>
          <button type="button" aria-pressed={kind === "template"} onClick={() => setKind("template")}><Layers size={17}/>{merchant ? "共享母版" : "本次母版"}<span>{projects.filter(p => p.kind === "template").length}</span></button>
        </div>
      </div>
      <div className={ui.filters}>
        <label className={ui.search}><Search size={16}/><input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder={kind === "template" ? "搜索母版名称" : "搜索作品名称"} aria-label="搜索项目名称"/></label>
        <div className={ui.selects}>
          {surface === "workspace" && <label><span className={ui.sr}>按点位筛选</span><select value={card ?? ""} onChange={e => router.push(libraryHref({...location, card:e.target.value}, fromTap))}><option value="">全部点位</option>{points.map(point => <option key={point.cardId} value={point.cardId}>{point.name}</option>)}</select></label>}
          {kind === "work" && <label><span className={ui.sr}>按来源筛选</span><select value={source} onChange={e => setSource(e.target.value)}><option value="">全部来源</option><option value="a2">{surface === "tap" ? "AI 生成" : "碰卡出片"}</option><option value="manual">手动剪辑</option></select></label>}
        </div>
      </div>
      {error ? <div className={ui.empty} role="alert"><FolderOpen/><h2>项目库暂未打开</h2><p>{error}</p><div className={ui.launch}><button type="button" className={ui.secondary} onClick={retry}>重新加载</button>{!!card && surface === "workspace" && <Link href={libraryHref({...location, card:undefined}, fromTap)} className={ui.secondary}>查看全部点位</Link>}</div></div>
        : !data ? <div className={ui.empty} role="status">正在读取你的项目…</div>
        : filtered.length ? <ul className={ui.rows}>{filtered.map(item => <RecordRow key={item.id} item={item} place={surface === "tap" ? undefined : points.find(p => p.cardId === item.cardId)?.name ?? item.cardId} customer={surface === "tap"} href={listProjectHref(location, item.id, fromTap)}/>)}</ul>
        : <div className={ui.empty}><span className={ui.emptyIcon}>{typed.length ? <SlidersHorizontal/> : <FolderOpen/>}</span><h2>{typed.length ? "没有匹配的项目" : kind === "work" ? "还没有剪辑作品" : "还没有剪辑母版"}</h2>
          <p>{typed.length ? "试试其他名称，或调整来源筛选。" : !points.length ? surface === "tap" ? "本店暂未开放剪辑服务。" : "当前没有已开放的创作点位。" : kind === "work" ? surface === "tap" ? "从自己的素材开始剪辑，也可以为 AI 生成的短片继续添一点想法。" : "从自己的素材新建项目，也可以在碰卡出片生成后继续剪辑。" : "在剪辑台将常用的镜头结构存为母版，以后可套用到新作品。"}</p>
          {typed.length > 0 && <button type="button" className={ui.textBtn} onClick={() => {setSearch("");setSource("");}}>清除筛选<ArrowRight size={15}/></button>}
        </div>}
    </section>
    {surface === "workspace" && <dialog ref={chooser} className={ui.dialog} aria-labelledby="pick-point">
      <div className={ui.dialogHead}><h2 id="pick-point">选择创作点位</h2><button aria-label="关闭" type="button" onClick={() => chooser.current?.close()}><X size={18}/></button></div>
      <p>选择提供本次创作素材的门店与点位。</p>
      <ul>{points.map(p => <li key={p.cardId}><Link href={newProjectHref(location, p.cardId, launch, fromTap)} onClick={() => chooser.current?.close()}>{p.name}<ChevronRight size={16}/></Link></li>)}</ul>
    </dialog>}
  </div>;
}
