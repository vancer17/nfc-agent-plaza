/** 门店主页、预览和管理表单共享的分区锚点及滚动定位。 */
"use client";

import { useEffect, useRef, useState, type ReactElement } from "react";

type Section = { id: string; label: string };

/** 调用页提供分区顺序、导航名称和自身的展示样式。 */
export function StoreSectionNav({ sections, label, className }: {
  sections: Section[];
  label: string;
  className: string;
}): ReactElement {
  const nav = useRef<HTMLElement>(null);
  const [active, setActive] = useState(sections[0]?.id);

  useEffect(/** 预览在弹窗内滚动，独立页面和管理表单跟随文档。 */ () => {
    const content = nav.current?.parentElement;
    if (!content) return;
    const elements = sections.map(/** 排除未展示的分区。 */ section => document.getElementById(section.id))
      .filter(/** 只保留已挂载节点。 */ (node): node is HTMLElement => Boolean(node));
    const preview = content.closest<HTMLElement>("[data-store-preview]");
    const scroller = preview ?? document.documentElement;
    const scrollTarget = preview ?? window;
    let requested = preview ? "" : location.hash.slice(1);
    let frame = 0;
    /** 选择当前顶栏下方的栏目，处理多个短栏目共享页尾的情况。 */
    function update(): void {
      frame = 0;
      // 与浏览器的原生锚点定位和预览内部滚动使用同一偏移，允许 1px 取整误差。
      const top = preview?.getBoundingClientRect().top ?? 0;
      let current = elements[0];
      for (const section of elements) {
        const margin = parseFloat(getComputedStyle(section).scrollMarginTop);
        if (section.getBoundingClientRect().top <= top + margin + 1) current = section;
      }
      const last = elements.at(-1);
      if (last && Math.ceil(scroller.scrollTop + scroller.clientHeight) >= scroller.scrollHeight) {
        // 多个短栏目可共用同一滚动位置，点击、深链和历史回退均以目标为准。
        const target = elements.find(/** 优先选中点击的目标。 */ element => element.id === requested);
        if (target && target.getBoundingClientRect().top >= (nav.current?.getBoundingClientRect().bottom ?? top)) {
          current = target;
        } else if (scroller.scrollTop > 0) current = last;
      } else {
        requested = "";
      }
      if (current) setActive(current.id);
    }
    /** 合并同一帧的布局和滚动通知。 */
    function schedule(): void {
      if (!frame) frame = window.requestAnimationFrame(update);
    }
    /** 记录页内定位，支持在同一滚动位置切换栏目。 */
    function onAnchor(event: MouseEvent): void {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a[href^="#"]');
      if (link && elements.some(/** 忽略其他导航的锚点。 */ element => element.id === link.hash.slice(1))) {
        requested = link.hash.slice(1);
        schedule();
      }
    }
    /** 处理浏览器前进和后退。 */
    function onHashChange(): void {
      requested = location.hash.slice(1);
      schedule();
    }
    const resize = new ResizeObserver(schedule);
    resize.observe(content);
    content.addEventListener("click", onAnchor);
    if (!preview) window.addEventListener("hashchange", onHashChange);
    scrollTarget.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    schedule();
    return /** 卸载后停止观测分区。 */ () => {
      window.cancelAnimationFrame(frame);
      resize.disconnect();
      content.removeEventListener("click", onAnchor);
      window.removeEventListener("hashchange", onHashChange);
      scrollTarget.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [sections]);

  return (
    <nav className={className} ref={nav} aria-label={label}>
      {sections.map(/** 保留原生链接的键盘和历史行为。 */ section => <a key={section.id} href={"#" + section.id}
        aria-current={active === section.id ? "location" : undefined}>{section.label}</a>)}
    </nav>
  );
}
