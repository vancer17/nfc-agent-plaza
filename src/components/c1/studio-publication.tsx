/** 准备发布。封面、文案与字幕始终绑定打开时的成片版本，生成建议不覆盖已保存内容。 */
import { useEffect, useRef, useState, type ReactElement } from "react";
import { Captions, Copy, Download, Sparkles, X } from "lucide-react";
import type { StudioPublication, StudioTurn, StudioVersion } from "@/domain/c1/studio";
import { readStudioJson } from "@/components/a2/studio-media";
import { StudioCover } from "./studio-cover";
import { useStudioResource } from "./use-studio-resource";
import s from "./studio-publication.module.css";

/** 保存只提交读到的修订号，其他窗口手改后不自动覆盖。 */
interface Saved { revision: number; draft: StudioPublication | null }
/** 由打开窗口的版本与本次播放位置确定素材范围。 */
interface Props {
  card: string; session: string; turns: StudioTurn[]; version: StudioVersion; atMs?: number;
  busy: boolean; ready: boolean; issue: string;
  generate: () => void; close: () => void;
}

/** 无助手建议时也可从画面制作封面，初始候选来自成片中不同位置的镜头。 */
function initialCover(version: StudioVersion): StudioPublication {
  const clips = version.clips;
  const times = clips.length ? [clips[0], clips[Math.floor(clips.length / 2)], clips.at(-1)!]
    .map(/** 避开镜头切换处。 */ clip => Math.min(version.durationMs - 1, Math.floor((clip.startMs + clip.endMs) / 2)))
    : [Math.floor(version.durationMs / 2)];
  return {title:"", xhs:"", moments:"", coverMs:times[0], candidates:[...new Set(times)], showTitle:true};
}

/** 打开时获取该版本的最新草稿，关闭时不将内容带到其他版本。 */
export function PublicationDialog(props: Props): ReactElement {
  const ref = useRef<HTMLDialogElement>(null);
  const params = new URLSearchParams({cardId:props.card, sessionId:props.session, version:String(props.version.version)});
  const url = "/api/c1/studio/publication?" + params;
  const {data, error, retry} = useStudioResource<Saved>(url);
  const [dirty, setDirty] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(/** 原生对话框保留焦点循环及遮罩。 */ () => { ref.current?.showModal(); }, []);
  /** Esc 与右上角关闭均先检查未保存的编辑。 */
  function leave(): void {
    if (saving) return;
    if (dirty) setDiscard(true);
    else props.close();
  }
  return <dialog className={s.modal} ref={ref} aria-label="准备发布"
    onCancel={/** 由应用控制草稿是否可离开。 */ event => { event.preventDefault(); leave(); }}>
    <header><strong>准备发布 · 第 {props.version.version} 版</strong>
      <button aria-label="关闭发布准备" disabled={saving} onClick={leave}><X/></button></header>
    {discard && <div role="alert" className={s.leave}>
      有尚未保存的修改
      <button onClick={/** 回到原稿。 */ () => setDiscard(false)}>继续编辑</button>
      <button disabled={saving} onClick={props.close}>放弃修改</button>
    </div>}
    {data ? <PublicationEditor {...props} initial={data} url={url} saving={saving}
      markDirty={/** 编辑草稿后离开需要确认。 */ () => { setDirty(true); setDiscard(false); }}
      setSaving={setSaving} reload={/** 显式重新打开服务器已保存的版本。 */ () => { setDirty(false); setDiscard(false); retry(); }}/>
      : error ? <p role="alert">{error} <button onClick={retry}>重试</button></p> : <p role="status">正在读取发布草稿…</p>}
  </dialog>;
}

/** 建议预览与可编辑草稿独立，切换平台只影响正文和复制范围。 */
function PublicationEditor({initial, url, version, turns, atMs, busy, ready, issue, generate, close, markDirty,
  saving, setSaving, reload}: Props & {
    initial: Saved; url: string; saving: boolean; markDirty: () => void; setSaving: (value: boolean) => void; reload: () => void;
  }): ReactElement {
  const latest = turns.findLast(/** 其他版本生成的文案不能混入本次草稿。 */ item =>
    item.previewVersion === version.version && item.status === "completed" && !!item.publication);
  const [draft, setDraft] = useState<StudioPublication>(/** 首次打开时可直接编辑上次建议。 */ () =>
    initial.draft ?? latest?.publication ?? initialCover(version));
  const [selected, setSelected] = useState(initial.draft ? undefined : latest?.requestId);
  const [channel, setChannel] = useState<"xhs" | "moments">("xhs");
  const [compare, setCompare] = useState(false);
  const [message, setMessage] = useState("");
  const [conflict, setConflict] = useState(false);
  const candidate = selected !== latest?.requestId ? latest?.publication : undefined;
  const proposal = compare && candidate;
  const visible = proposal || draft;
  const locked = saving || !!proposal;
  const copying = [visible.title,visible[channel]].filter(Boolean).join("\n\n");
  const [manual, setManual] = useState(false);
  const task = turns.findLast(/** 仅反映当前版本的发布请求。 */ turn => turn.previewVersion === version.version && turn.publish);
  const generating = task?.status === "queued" || task?.status === "running";
  /** 用户主动采纳或修改时才替换草稿内容。 */
  function edit(patch: Partial<StudioPublication>): void {
    markDirty();
    setManual(false);
    setMessage("");
    setDraft({...draft,...patch});
  }
  /** 保存只影响本版的发布资料，发生冲突保留输入以便复制。 */
  async function save(): Promise<void> {
    setSaving(true);
    setMessage("");
    try {
      const response = await fetch(url, {method:"PUT", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({revision:initial.revision, draft}), signal:AbortSignal.timeout(20000)});
      if (response.status === 409) { setConflict(true); return; }
      await readStudioJson<Saved>(response);
      close();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "保存失败，请重试。");
    } finally { setSaving(false); }
  }
  /** 不支持系统剪贴板的浏览器提供可全选的完整文本。 */
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(copying);
      setMessage("已复制标题与文案");
    } catch { setManual(true); }
  }
  return <>
    <div className={s.main}>
      <StudioCover version={version} time={visible.coverMs} current={atMs} disabled={locked}
        candidates={visible.candidates.length ? visible.candidates : initialCover(version).candidates}
        title={visible.showTitle ? visible.title : ""} choose={/** 更换封面不触发生成。 */ time => edit({coverMs:time})}/>
      <section className={s.fields} aria-label="发布文字">
        <div className={s.channels}>
          <button aria-pressed={channel === "xhs"} onClick={/** 换回独立的小红书文案。 */ () => setChannel("xhs")}>小红书</button>
          <button aria-pressed={channel === "moments"} onClick={/** 切到朋友圈文案。 */ () => setChannel("moments")}>朋友圈</button>
        </div>
        <label>标题<input value={visible.title} maxLength={80} readOnly={locked} placeholder="填写标题或让助手生成"
          onChange={/** 标题与封面可实时同步。 */ event => edit({title:event.target.value})}/></label>
        <label>发布文案<textarea rows={5} maxLength={4000} readOnly={locked} value={visible[channel]} placeholder="写点想分享的内容"
          onChange={/** 未选中渠道的手改内容原样保留。 */ event => edit({[channel]:event.target.value})}/></label>
        <div className={s.row}>
          <label><input type="checkbox" checked={visible.showTitle} disabled={locked}
            onChange={/** 已有片内文字时可以关闭封面叠字。 */ event => edit({showTitle:event.target.checked})}/>封面显示标题</label>
          <button disabled={!copying} onClick={copy}><Copy/>复制文案</button>
        </div>
        {manual && <textarea readOnly aria-label="手动复制标题与文案" value={copying} rows={3}
          onFocus={/** 点击后选中完整标题与正文。 */ event => event.target.select()}/>}
        <div className={s.row}>
          {candidate && <button className={s.accent} disabled={saving}
            onClick={/** 先预览再替换，返回时手改仍在。 */ () => { setManual(false); setCompare(!compare); }}>
            {proposal ? "返回我的草稿" : "查看助手建议"}</button>}
          {proposal ? <button className={s.accent} onClick={/** 接受当前建议后仍需保存才会持久化。 */ () => {
            edit(proposal); setSelected(latest?.requestId); setCompare(false);
          }}>采用这份建议</button>
            : <button disabled={saving || busy || !ready} onClick={generate}><Sparkles/>
              {generating ? "正在生成…" : latest || initial.draft ? "重新生成" : "让助手生成"}</button>}
        </div>
        {latest && <p>请核对涉及商品或服务的描述。</p>}
        {(message || issue) && <p role="status">{message || issue}</p>}
        {task?.status === "failed" && <p role="alert">{task.reply || "发布文案生成失败，仍可手动编辑。"}</p>}
        {conflict && <p role="alert">这版草稿有更新。请先复制要保留的文字。
          <button onClick={reload}>放弃本地编辑并重载</button></p>}
      </section>
    </div>
    <footer>
      <a href={version.downloadUrl} download><Download/>MP4</a>
      {!!(version.subtitles.length || version.transcript?.length) && <a href={version.url + "&format=srt"} download><Captions/>字幕 SRT</a>}
      <button className={s.save} disabled={locked || conflict} onClick={save}>{saving ? "保存中…" : "保存到这版"}</button>
    </footer>
  </>;
}
