/** 创作助手的文字回复。只有位于对话当时所看成片内的时间引用才可跳转。 */
import type { ReactElement, ReactNode } from "react";
import type { StudioTurn, StudioVersion } from "@/domain/c1/studio";
import s from "./creative-studio.module.css";

/** 依照回执版本解析分秒，时间超界、无对应成片、格式错误都保留原文。 */
export function StudioReply({turn, versions, view}: {
  turn: StudioTurn;
  versions: StudioVersion[];
  view: (version: number, atMs: number) => void;
}): ReactNode {
  const {reply} = turn;
  if (!reply) return turn.status === "queued" ? "等待开始…" : turn.status === "running" ? "正在创作…" : "";
  const version = versions.find(/** 不把普通文案或未授权的旧稿误关联到当前预览。 */ item => item.version === turn.previewVersion);
  if (!version || turn.status !== "completed") return reply;
  const parts: (string | ReactElement)[] = [];
  let offset = 0;
  for (const hit of reply.matchAll(/(?<![\d:])\[?(\d{1,3}):([0-5]\d)(?:\.(\d{1,3}))?\]?(?![\d:])|\[(\d{1,3}(?:\.\d{1,3})?)\s*(?:s|秒)\]/gi)) {
    const ms = hit[4] ? Math.round(Number(hit[4]) * 1000) : (+hit[1] * 60 + +hit[2]) * 1000 + +(hit[3] ?? "").padEnd(3, "0");
    if (ms >= version.durationMs) continue;
    const stamp = hit[0].replaceAll("[", "").replaceAll("]", "");
    parts.push(reply.slice(offset, hit.index), <button key={hit.index} className={s.stamp}
      aria-label={"定位第 " + version.version + " 版 " + stamp}
      onClick={/** 回看不会采用或覆盖稿件。 */ () => view(version.version, ms)}>{stamp}</button>);
    offset = hit.index + hit[0].length;
  }
  return [...parts, reply.slice(offset)];
}
