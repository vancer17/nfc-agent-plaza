/** 成片按句剪辑。界面只提交当前版本的句子标识和调整，起止时间与实际删段由服务端核定。 */
import { ArrowLeft, AudioLines, Scissors, Undo2 } from "lucide-react";
import { useState, type ReactElement } from "react";
import type { StudioAction, StudioSubtitle, StudioTurn, StudioVersion } from "@/domain/c1/studio";
import { clock } from "./studio-view";
import s from "./studio-tools.module.css";

/** 两种操作共用创作队列，转写完成不会新建视频版本。 */
type Speech = NonNullable<Extract<StudioAction,{action:"create"}>["speech"]>;

/** 时间定位沿用当前播放器。旧版本需显式切换编辑基础再提交。 */
interface Props {
  cloud?: boolean; local?: boolean; version: StudioVersion; turns: StudioTurn[]; different: boolean; locked: boolean; issue: string; ready: boolean;
  close: () => void; seek: (atMs:number) => void; branch: () => void; run: (speech:Speech, prompt:string) => void;
}

/** 在分秒后补充分数，避免同一秒内短句的时间相同。 */
function timestamp(ms:number): string {
  return clock(ms) + (ms % 1000 ? "." + String(ms % 1000).padStart(3,"0").replace(/0+$/, "") : "");
}

/** 有独立字幕时沿用该轨，无字幕时提供本版的语音识别入口。 */
export function StudioLines(props: Props): ReactElement {
  const {version, turns, close, locked, run, ready, issue} = props;
  const lines = version.subtitles.length ? version.subtitles : version.transcript;
  const last = turns.findLast(/** 识别状态只能来自同一版。 */ turn => turn.previewVersion === version.version && turn.speech === "transcribe");
  return <section className={s.panel} aria-label="按句剪辑">
    <header><button onClick={close} aria-label="返回创作对话"><ArrowLeft/></button>
      <strong>按句剪辑</strong><span>第 {version.version} 版</span></header>
    {lines?.length ? <LinesEditor {...props} lines={lines}/> : version.hasForeground === false ?
      <div className={s.notice}><AudioLines/><strong>这版没有独立字幕、原声或配音</strong>
        <p>可以先让助手添加字幕，或切换到有口播的版本。</p></div> :
      <div className={s.notice}>
        <AudioLines/>
        <strong>先识别视频里的说话声</strong>
        <p>识别后可以修改字幕或剪掉整句。画面里已有的文字会保留。</p>
        {last && <p role="status">{last.reply || "正在识别口播…"}</p>}
        {props.local === false ? <p>当前设备未安装本地语音识别组件。</p> :
        <button className={s.primary} disabled={locked || !ready}
          onClick={/** 在对应版本上建立可回查的语音时间。 */ () =>
            run({action:"transcribe"}, "识别第 " + version.version + " 版的口播并按句列出。")}>
          {last && !locked ? "重新识别" : "识别口播"}</button>}
        {props.cloud && version.durationMs<=300000 &&
          <button className={s.stamp} disabled={locked || !ready}
            onClick={() => run({action:"transcribe",cloud:true},"云端识别第 "+version.version+" 版口播。")}>
            云端识别 · 仅发送音频</button>}
      </div>}
    {(issue || !ready) && <p role="alert" className={s.issue}>{issue || "创作助手暂时离线。"}</p>}
  </section>;
}

/** 词句修改与删除在本地分开预览，点确认后才交给工作进程。 */
function LinesEditor({version, lines, branch, different, locked, ready, run, seek, close}: Props & {lines:StudioSubtitle[]}): ReactElement {
  const [edits,setEdits] = useState<Record<string,{text:string;deleted:boolean}>>({});
  const entries = lines.map(/** 未编辑的句子保留原值。 */ line => ({...line, ...(edits[line.id] ?? {deleted:false})}));
  const removed = entries.filter(/** 预估仅包含明确删除的句子。 */ item => item.deleted);
  const cut = removed.reduce(/** 时间范围来自成片，停顿不会被一起吞掉。 */ (ms,item) => ms + item.endMs - item.startMs, 0);
  const invalid = entries.some(/** 空文本不能表示删片。 */ item => !item.deleted && (!item.text.trim() || item.text.length > 500));
  const changed = entries.some(/** 只增加识别字幕也是一次有效预览。 */ (item,i) => item.text !== lines[i].text || item.deleted);
  const label = cut ? "确认剪掉并预览" : version.subtitles.length ? "预览字幕修改" : "添加字幕并预览";
  const empty = removed.length === lines.length || cut >= version.durationMs;
  /** 按毫秒精度展示，丢弃无意义的尾零。 */
  const toSeconds = (ms:number):number => Number((ms / 1000).toFixed(3));
  /** 提交文字和删除状态，用户不能通过这些字段改动时间范围。 */
  function save(): void {
    run({action:"edit",lines:entries.map(/** 已删范围仍保留原文以供服务端核对。 */ (line,i) => ({
      id:line.id, text:line.deleted ? lines[i].text : line.text.trim(), deleted:line.deleted || undefined,
    }))}, cut ? "剪掉选中的 " + removed.length + " 句并预览。" : "将这版字幕添加到画面，保留原声和镜头。");
  }
  return <>
    <div className={s.body}>
      <p>{version.subtitles.length ? "独立字幕" : "口播转写"} · 改字不会改动原声</p>
      {entries.map(/** 根据版本内真实毫秒时间定位。 */ (item,i) => <div className={s.sentence} key={item.id}>
        <div className={s.row}>
          <button className={s.stamp} aria-label={"定位第 " + (i + 1) + " 句"}
            onClick={/** 仅移动预览位置。 */ () => seek(item.startMs)}>
            {timestamp(item.startMs)} – {timestamp(item.endMs)}
          </button>
          <button disabled={locked || !version.editable} onClick={/** 确认前可以逐句撤回。 */ () => {
            seek(item.startMs);
            setEdits({...edits,[item.id]:{text:item.text,deleted:!item.deleted}});
          }}>{item.deleted ? <><Undo2/>恢复这句</> : <><Scissors/>剪掉这句</>}</button>
        </div>
        <textarea aria-label={"第 " + (i + 1) + " 句字幕"} disabled={item.deleted} readOnly={locked || !version.editable}
          rows={item.text.length > 20 ? 3 : 1} maxLength={500} value={item.text}
          onChange={/** 改字只更新该句的草稿。 */ event => setEdits({...edits,[item.id]:{text:event.target.value,deleted:false}})}/>
      </div>)}
    </div>
    <footer>
      <p role="status">{empty ? "至少保留一句" : invalid ? "请填写字幕文字，或选择剪掉这句。" : cut ?
        "将同步剪掉 " + toSeconds(cut) + " 秒音画 · 预计剩 " + toSeconds(version.durationMs - cut) + " 秒"
        : "仅改字幕 · 原声与时长不变"}</p>
      {!version.editable ? <p>这版没有可编辑的时间线。</p> :
        different ? <button className={s.primary} disabled={locked} onClick={branch}>从第 {version.version} 版继续</button> :
          <button className={s.primary} disabled={locked || !ready || empty || invalid || (!changed && !!version.subtitles.length)}
            onClick={save}>{label}</button>}
      <button onClick={close}>取消</button>
    </footer>
  </>;
}
