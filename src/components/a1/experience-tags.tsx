/** 体验标签按当前容器宽度折叠，收起后仍能看到并取消所有已选项。 */
"use client";

import { Check, ChevronDown } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { TagOption } from "@/domain/a1/schema";
import styles from "./experience-flow.module.css";

interface ExperienceTagsProps {
  options: TagOption[];
  selected: string[];
  notice: string | null;
  onToggle: (tagId: string) => void;
}

/** 按原顺序排入两行。遇到选中的后排标签时，为它让出末尾未选项的位置。 */
function collapsedPrefix(buttons: HTMLButtonElement[], width: number, gap: number): number {
  const widths = buttons.map(button => button.getBoundingClientRect().width);
  const selected = buttons.map(button => button.getAttribute("aria-pressed") === "true");
  function fits(prefix: number) {
    let used = 0;
    let rows = 1;
    for (let index = 0; index < widths.length; index++) {
      if (index >= prefix && !selected[index]) continue;
      const next = used ? used + gap + widths[index] : widths[index];
      if (next > width) {
        if (++rows > 2) return false;
        used = widths[index];
      } else used = next;
    }
    return true;
  }
  let start = 0;
  let end = buttons.length;
  while (start < end) {
    const middle = Math.ceil((start + end) / 2);
    if (fits(middle)) start = middle;
    else end = middle - 1;
  }
  return start;
}

export function ExperienceTags({ options, selected, notice, onToggle }: ExperienceTagsProps) {
  const id = useId();
  const group = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [prefix, setPrefix] = useState(options.length);
  const collapsed = !expanded && prefix < options.length;

  useLayoutEffect(() => {
    const list = group.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const buttons = Array.from(list.querySelectorAll("button"));
    const measure = () => {
      const width = list.getBoundingClientRect().width;
      if (width) setPrefix(collapsedPrefix(buttons, width, parseFloat(getComputedStyle(list).columnGap)));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    buttons.forEach(button => observer.observe(button));
    return () => observer.disconnect();
  }, [options, selected]);

  return <div className="mt-4 min-w-0 sm:mt-5">
    <div className="flex min-h-11 items-center justify-between gap-2">
      <p className="text-sm font-bold">体验标签<span className="font-normal text-slate-500">（选填）</span></p>
      {prefix < options.length && <button type="button" aria-controls={id} aria-expanded={expanded}
        className="inline-flex min-h-11 shrink-0 items-center gap-1 text-sm font-semibold text-blue-700"
        onClick={() => setExpanded(!expanded)}>
        {expanded ? "收起" : "全部 " + options.length + " 项"}
        <ChevronDown aria-hidden="true" className={expanded ? "size-4 rotate-180" : "size-4"} />
      </button>}
    </div>
    <div ref={group} id={id} role="group" aria-label="体验标签" className={styles.tags}
      data-full={!expanded && selected.length === 3 || undefined} data-collapsed={collapsed || undefined}>
      {options.map(({ tagId, label }, index) => {
        const active = selected.includes(tagId);
        return <button type="button" key={tagId} aria-pressed={active}
          onClick={() => onToggle(tagId)}
          className={`flex min-h-11 items-center gap-1.5 rounded-[1.375rem] border px-3 py-2 text-sm font-bold transition ${
            active ? "border-blue-600 bg-blue-600 text-white"
              : "border-stone-900/12 bg-white/75 text-stone-700 hover:border-blue-400/40"
          } ${!active && collapsed && index >= prefix ? styles.folded : ""}`}>
          {active && <Check aria-hidden="true" className="size-3.5 shrink-0" />}
          <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
        </button>;
      })}
    </div>
    {notice && <p role="status" className="mt-2 text-xs text-amber-800">{notice}</p>}
  </div>;
}
