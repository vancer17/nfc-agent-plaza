/** 当前作品的素材区。预览和附给助手独立，只在进入可视区域时加载视频封面。 */
import Image from "next/image";
import { Check, FileVideo, Layers, Plus, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import type { A2Asset } from "@/domain/a2/model";
import type { StudioMusic, StudioSource, StudioState, StudioVersion } from "@/domain/c1/studio";
import { clock, durationMs } from "./studio-view";
import s from "./creative-studio.module.css";

/** 不为整份历史库预加载视频流。组件卸载时释放浏览器观察器。 */
export function MovieCover({url}: {url: string}): ReactElement {
  const poster = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(/** 滚动到素材附近才加载首帧。 */ () => {
    if (!poster.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(/** 只加载一次。 */ ([entry]) => {
      if (entry.isIntersecting) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(poster.current);
    return /** 取消不再需要的首帧请求。 */ () => observer.disconnect();
  }, []);
  return <span ref={poster} className={s.poster} aria-hidden="true">
    <FileVideo/>{visible && <video src={url + "#t=0.1"} muted playsInline preload="metadata"/>}
  </span>;
}

/** 素材卡的播放和引用分别对应两个按钮，避免只想查看就改变模型输入。 */
interface MaterialsProps {
  children?: ReactNode;
  assets: A2Asset[];
  sources: StudioSource[];
  shopPhotos: StudioState["shopPhotos"];
  music?: StudioMusic[];
  version?: StudioVersion;
  selected: string[];
  current?: string;
  loading: boolean;
  locked: boolean;
  preview: (id: string) => void;
  toggle: (id: string) => void;
  upload: () => void;
}

/** 已经进入会话的原片仍按真实来源归类。 */
export function StudioMaterials({children, assets, sources, shopPhotos = [], music, version, selected, current, loading, locked, preview, toggle, upload}: MaterialsProps): ReactElement {
  const generated = new Set(sources.map(/** 提取可用出片标识。 */ item => item.asset.id));
  const photos = new Set(shopPhotos.map(/** 区分门店资料与个人上传。 */ item => item.id));
  const logos = new Set(shopPhotos.filter(/** 仅已标注的标志可叠入片尾。 */ item => item.logo)
    .map(/** 标识与名称分开，避免同名照片误标。 */ item => item.id));
  const local = assets.filter(/** 仅列出本作的其他上传。 */ item => !generated.has(item.id) && !photos.has(item.id));
  /** 生成一个可独立预览、引用的素材卡。 */
  function tile(asset: A2Asset): ReactElement {
    const checked = selected.includes(asset.id);
    return <div key={asset.id} className={s.tile}>
      <button className={s.source} title={asset.name} aria-label={"预览 " + asset.name} aria-pressed={asset.id === current}
        onClick={/** 切换中间播放器的原片。 */ () => preview(asset.id)}>
        <span className={s.thumb}>
          {asset.kind === "image" ? <Image alt="" fill unoptimized src={asset.url}/> : <MovieCover url={asset.url}/>}
          {asset.kind === "video" && <small>{clock(durationMs(asset))}</small>}
          {logos.has(asset.id) && <small>标志</small>}
        </span>
        <span>{asset.name}</span>
      </button>
      <button className={s.tick} aria-label={"引用 " + asset.name} aria-pressed={checked} disabled={loading || locked}
        onClick={/** 修改当前输入框中明确选择的素材。 */ () => toggle(asset.id)}>
        {checked ? <Check/> : <Plus/>}
      </button>
    </div>;
  }
  return <div className={s.materials}>
    {version && <UsedMaterials version={version} assets={assets} sources={generated} photos={photos}
      track={music?.find(/** 上传但未混入的音乐不属于这版成片。 */ item => item.id === version.sound?.musicId)}/>}
    {children}
    <h3>碰卡出片 <span>{sources.length}</span></h3>
    {!sources.length && <p>本店暂无可用成片。可以先导入照片或视频。</p>}
    <div className={s.assets}>
      {sources.map(/** 沿用出片时间排序。 */ item => tile(item.asset))}
      <button className={s.importButton} disabled={loading || locked} onClick={upload}>
        <span className={s.thumb}><Plus/>{loading ? "正在导入…" : "导入素材"}</span>
      </button>
    </div>
    {shopPhotos.length > 0 && <><h3>本店照片与标志 <span>{shopPhotos.length}</span></h3>
      <div className={s.assets}>{shopPhotos.map(tile)}</div></>}
    {local.length > 0 && <><h3>本地导入 <span>{local.length}</span></h3><div className={s.assets}>{local.map(tile)}</div></>}
  </div>;
}

/** 只从当前成片的实际轨道和生成素材记录展示出处，其他回合提交的附件不计入。 */
function UsedMaterials({version, assets, sources, photos, track}: {
  version: StudioVersion; assets: A2Asset[]; sources: Set<string>; photos: Set<string>; track?: StudioMusic;
}): ReactElement {
  const dialog = useRef<HTMLDialogElement>(null);
  const roles = new Map<string, string[]>();
  /** 一个来源可多次出现在同一作品里。 */
  function add(id: string, label: string): void {
    const labels = roles.get(id) ?? [];
    labels.push(label);
    roles.set(id, labels);
  }
  version.clips.forEach(/** 镜头顺序按导出结果。 */ (clip, i) => add(clip.assetId, "镜头 " + (i + 1)));
  if (version.logoId) add(version.logoId, "门店标志");
  for (const item of version.generated ?? []) {
    if (!roles.has(item.id)) add(item.id, item.kind === "voice" ? "配音" : item.kind === "effect" ? "音效" : "生成画面");
  }
  return <>
    <button className={s.used} onClick={/** 查看时不改变附件或版本。 */ () => dialog.current?.showModal()}>
      <Layers/>用到的资料</button>
    <dialog ref={dialog} aria-label="成片资料来源" className={s.modal}>
      <div><strong>第 {version.version} 版用到的资料</strong>
        <button aria-label="关闭资料来源" onClick={/** 返回素材列表。 */ () => dialog.current?.close()}><X/></button></div>
      {Array.from(roles, /** 只展示服务端仍允许读取的资料信息。 */ ([id, labels]) => {
        const asset = assets.find(/** 读取可见素材名称。 */ item => item.id === id);
        const made = version.generated?.find(/** 生成的附加素材按本版记录查找。 */ item => item.id === id);
        const source = made ? id.startsWith("c-") ? "本地制作" : "生成素材" : photos.has(id) ? "本店" : sources.has(id) ? "碰卡出片" : asset ? "本地导入" : "";
        return <div key={id} className={s.origin}>
          <strong>{asset?.name ?? made?.name ?? "资料已不可用"}</strong>
          <span>{[source, ...labels].filter(Boolean).join(" · ")}</span>
        </div>;
      })}
      {track && <div className={s.origin}><strong>{track.name}</strong><span>授权配乐</span></div>}
      {!roles.size && !track && <p>这一版没有可查的素材记录。</p>}
    </dialog>
  </>;
}
