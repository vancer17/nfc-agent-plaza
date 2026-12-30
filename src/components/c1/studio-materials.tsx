/** 当前作品的素材区。预览和附给助手独立，只在进入可视区域时加载视频封面。 */
import Image from "next/image";
import { Check, FileVideo, Plus } from "lucide-react";
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import type { A2Asset } from "@/domain/a2/model";
import type { StudioSource } from "@/domain/c1/studio";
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
  selected: string[];
  current?: string;
  loading: boolean;
  locked: boolean;
  preview: (id: string) => void;
  toggle: (id: string) => void;
  upload: () => void;
}

/** 已经进入会话的原片仍按真实来源归类。 */
export function StudioMaterials({children, assets, sources, selected, current, loading, locked, preview, toggle, upload}: MaterialsProps): ReactElement {
  const generated = new Set(sources.map(/** 提取可用出片标识。 */ item => item.asset.id));
  const local = assets.filter(/** 仅列出本作的其他上传。 */ item => !generated.has(item.id));
  /** 生成一个可独立预览、引用的素材卡。 */
  function tile(asset: A2Asset): ReactElement {
    const checked = selected.includes(asset.id);
    return <div key={asset.id} className={s.tile}>
      <button className={s.source} title={asset.name} aria-label={"预览 " + asset.name} aria-pressed={asset.id === current}
        onClick={/** 切换中间播放器的原片。 */ () => preview(asset.id)}>
        <span className={s.thumb}>
          {asset.kind === "image" ? <Image alt="" fill unoptimized src={asset.url}/> : <MovieCover url={asset.url}/>}
          {asset.kind === "video" && <small>{clock(durationMs(asset))}</small>}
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
    {children}
    <h3>碰卡出片 <span>{sources.length}</span></h3>
    {!sources.length && <p>本店暂无可用成片。可以先导入照片或视频。</p>}
    <div className={s.assets}>
      {sources.map(/** 沿用出片时间排序。 */ item => tile(item.asset))}
      <button className={s.importButton} disabled={loading || locked} onClick={upload}>
        <span className={s.thumb}><Plus/>{loading ? "正在导入…" : "导入素材"}</span>
      </button>
    </div>
    {local.length > 0 && <><h3>本地导入 <span>{local.length}</span></h3><div className={s.assets}>{local.map(tile)}</div></>}
  </div>;
}
