"use client";

import { useEffect, useRef, useState } from "react";
import styles from "./storefront.module.css";

type Section = { id: string; label: string };

export function StorefrontNav({ sections }: { sections: Section[] }) {
  const nav = useRef<HTMLElement>(null);
  const [active, setActive] = useState(sections[0]?.id);

  useEffect(() => {
    const content = nav.current?.parentElement;
    if (!content) return;
    const elements = sections.map(section => document.getElementById(section.id))
      .filter((node): node is HTMLElement => Boolean(node));
    const preview = content.closest<HTMLElement>("[data-store-preview]");
    const scroller = preview ?? document.documentElement;
    const scrollTarget = preview ?? window;
    let requested = preview ? "" : location.hash.slice(1);
    let frame = 0;
    function update() {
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
        const target = elements.find(element => element.id === requested);
        if (target && target.getBoundingClientRect().top >= (nav.current?.getBoundingClientRect().bottom ?? top)) {
          current = target;
        } else if (scroller.scrollTop > 0) current = last;
      } else {
        requested = "";
      }
      if (current) setActive(current.id);
    }
    function schedule() {
      if (!frame) frame = window.requestAnimationFrame(update);
    }
    function onAnchor(event: MouseEvent) {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a[href^="#"]');
      if (link && elements.some(element => element.id === link.hash.slice(1))) {
        requested = link.hash.slice(1);
        schedule();
      }
    }
    function onHashChange() {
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
    return () => {
      window.cancelAnimationFrame(frame);
      resize.disconnect();
      content.removeEventListener("click", onAnchor);
      window.removeEventListener("hashchange", onHashChange);
      scrollTarget.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [sections]);

  return (
    <nav className={styles.sectionNav} ref={nav} aria-label="本店栏目">
      {sections.map(section => <a key={section.id} href={"#" + section.id}
        aria-current={active === section.id ? "location" : undefined}>{section.label}</a>)}
    </nav>
  );
}
