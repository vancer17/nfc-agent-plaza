/** 声音面板的可选时间控制。按秒填写，传输与快照统一使用毫秒。 */
import type { ReactElement } from "react";
import type { StudioSound } from "@/domain/c1/studio";
import s from "./studio-tools.module.css";

/** 调整单曲的播放窗口与局部音量。 */
interface Props {
  sound: StudioSound; duration: number; trackMs: number; disabled: boolean;
  change: (sound: StudioSound) => void;
}

/** 显示当前时间，兼容小于一秒的裁剪和渐变。 */
function Time({label,ms,max,set}: {label:string; ms:number; max:number; set:(ms:number)=>void}): ReactElement {
  return <label>{label}<input type="number" min={0} max={max/1000} step={0.001} inputMode="decimal" value={ms/1000}
    onChange={/** 只接受有限非负秒数，不允许超过轨道长度。 */ event =>
      set(Math.max(0, Math.min(max, Math.round((event.target.valueAsNumber || 0)*1000))))}/></label>;
}

/** 默认从片头播放至片尾。仅主动展开时展示局部参数。 */
export function MusicTiming({sound,duration,trackMs,disabled,change}: Props): ReactElement {
  const start = sound.startMs ?? 0, end = sound.endMs ?? duration;
  const parts = sound.levels ?? [];
  const cursor = parts.at(-1)?.endMs ?? start;
  /** 逐个更新局部区间，其他区间原样保留。 */
  function update(index:number, patch:Partial<typeof parts[number]>): void {
    const levels = parts.slice();
    levels[index] = {...levels[index], ...patch};
    change({...sound,levels});
  }
  return <details className={s.timing}>
    <summary>配乐区间、淡入淡出和局部音量</summary>
    <fieldset disabled={disabled}>
      <legend>时间单位为秒，原曲播完后循环</legend>
      <div className={s.pair}>
        <Time label="从成片第几秒开始" ms={start} max={duration}
          set={/** 默认从片头开始。 */ ms => change({...sound,startMs:ms || undefined})}/>
        <Time label="结束时间" ms={end} max={duration}
          set={/** 贴齐片尾时随成片长度变化。 */ ms => change({...sound,endMs:ms === duration ? undefined : ms})}/>
        <Time label="原曲起播位置" ms={sound.offsetMs ?? 0} max={trackMs-1}
          set={/** 只跳过原曲开头。 */ ms => change({...sound,offsetMs:ms || undefined})}/>
      </div>
      <div className={s.pair}>
        <Time label="淡入时长" ms={sound.fadeInMs ?? 0} max={duration}
          set={/** 相对配乐入点。 */ ms => change({...sound,fadeInMs:ms || undefined})}/>
        <Time label="淡出时长" ms={sound.fadeOutMs ?? 0} max={duration}
          set={/** 相对配乐出点。 */ ms => change({...sound,fadeOutMs:ms || undefined})}/>
      </div>
      {parts.map(/** 局部静音不会移除其他区间的背景声。 */ (part,i) => <div key={i}>
        <div className={s.row}><strong>局部音量 {i+1} · {part.volume}%</strong>
          <button onClick={/** 删除后恢复该段默认音量。 */ () => change({...sound,
            levels:parts.length > 1 ? parts.filter(/** 仅删除指定区间。 */ (_,n) => n !== i) : undefined})}>移除</button>
        </div>
        <input type="range" aria-label={"局部音量 "+(i+1)} min={0} max={100} value={part.volume}
          onChange={/** 以百分数直接设置，独立于全曲音量。 */ event => update(i,{volume:event.target.valueAsNumber})}/>
        <div className={s.pair}>
          <Time label={`第 ${i+1} 段开始`} ms={part.startMs} max={duration}
            set={/** 从本时刻开始切换音量。 */ startMs => update(i,{startMs})}/>
          <Time label={`第 ${i+1} 段结束`} ms={part.endMs} max={duration}
            set={/** 从本时刻起恢复全曲音量。 */ endMs => update(i,{endMs})}/>
        </div>
      </div>)}
      <button className={s.stamp} disabled={parts.length >= 8 || cursor >= end}
        onClick={/** 默认新增两秒的轻声段，可直接修改。 */ () => change({...sound,
          levels:[...parts,{startMs:cursor,endMs:Math.min(end,cursor+2000),volume:Math.floor(sound.volume/2)}]})}>添加局部音量</button>
    </fieldset>
  </details>;
}
