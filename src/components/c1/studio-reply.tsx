/** 创作助手的文字回复。只在本轮可见的成片上绑定时间点，切换播放器不会改变历史回复的含义。 */
import type { ReactElement, ReactNode } from "react";
import type { StudioTurn, StudioVersion } from "@/domain/c1/studio";
import { clock } from "./studio-view";
import s from "./creative-studio.module.css";

/** 同一分句内按标注选版，连续区间沿用起点的版本。冲突或没有对应稿件时不猜测。 */
function targetVersion(turn: StudioTurn, context: string, prior?: number): number | undefined {
  const labels = new Set<number | undefined>();
  for (const label of context.matchAll(/第([\d一二三四五六七八九十百零、/ \t]+)版|原稿|旧稿|新稿|成片|原片/g)) {
    // 约定单个阿拉伯数字版号，其他写法和原片不回退到默认成片。
    if (label[1]) labels.add(Number(label[1]) || undefined);
    else if (label[0] === "原稿" || label[0] === "旧稿") labels.add(turn.previewVersion);
    else if (label[0] === "成片") labels.add(turn.version ?? turn.previewVersion);
    else if (label[0] === "新稿") labels.add(turn.version ?? undefined);
    else return;
  }
  if (!labels.size) return prior;
  return labels.size === 1 ? labels.values().next().value : undefined;
}

/** 交付回合默认定位到新成片，仅点评时定位到当时的预览版。 */
export function StudioReply({turn, versions, view}: {
  turn: StudioTurn;
  versions: StudioVersion[];
  view: (version: number, atMs: number) => void;
}): ReactNode {
  const {reply: receipt} = turn;
  if (!receipt) return turn.status === "queued" ? "等待开始…" : turn.status === "running" ? "正在创作…" : "";
  const current = turn.version ?? turn.previewVersion;
  if (!current || turn.status !== "completed") return receipt;
  const available = new Map<number, StudioVersion>();
  for (const item of versions) {
    // 只用所选素材时不关联旧稿；未来新增的同号版本也不能补全当时不存在的引用。
    const earlier = turn.version ? item.version < turn.version : item.createdAt < turn.createdAt;
    if (item.version === turn.version || (!turn.onlySelected && (item.version === turn.previewVersion || earlier))) {
      available.set(item.version, item);
    }
  }
  const film = available.get(current);
  if (!film) return receipt;
  // 只在交付该版本的当轮展示创作说明。后续点评即使在看同一版，也有自己的回答。
  const note = turn.version === null ? undefined : film.creativeNote;
  const reply = note || receipt;
  const parts: (string | ReactElement)[] = [];
  const times = /(?<![\d\[]|\d:)\[?(\d{1,3}):([0-5]\d(?:\.\d{1,3})?)\]?(?![\d\]]|[:.]\d)|\[(\d{1,3}(?:\.\d{1,3})?) *(?:s|秒)\]/gi;
  let offset = 0, start = 0;
  for (const clause of reply.split(/(?<=[，,。？！；;!?\r\n])|(?<=\.)(?!\d)/)) {
    let prior: number | undefined = current, cursor = 0;
    const hits = [...clause.matchAll(times)];
    for (const hit of hits) {
      const end = hit.index + hit[0].length;
      // 两个时间点之间的标签归后一个，最后一个时间点还需检查紧随其后的标注。
      const tail = hit === hits.at(-1) ? clause.slice(end) : "";
      prior = targetVersion(turn, clause.slice(cursor, hit.index) + " " + tail, prior);
      cursor = end;
      const version = prior && available.get(prior);
      if (!version || hit[0].startsWith("[") !== hit[0].endsWith("]")) continue;
      const ms = Math.round((hit[3] ? +hit[3] : +hit[1] * 60 + +hit[2]) * 1000);
      if (ms >= version.durationMs) continue;
      const stamp = hit[0].replaceAll("[", "").replaceAll("]", "");
      const index = start + hit.index;
      parts.push(reply.slice(offset, index), <button key={index} className={s.stamp}
        aria-label={"定位第 " + version.version + " 版 " + stamp}
        onClick={/** 回看不会采用或覆盖稿件。 */ () => view(version.version, ms)}>{stamp}</button>);
      offset = start + end;
    }
    start += clause.length;
  }
  parts.push(reply.slice(offset));
  if (!note) return parts;
  return <>
    <strong>AI 创作说明</strong>
    <div className={s.creativeNote}>{parts}</div>
    <div className={s.filmInfo}><strong>成片信息</strong> {clock(film.durationMs)} · {receipt}</div>
  </>;
}
