/** 工作台内已开放服务的门店点位与当前任务区。 */
"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useRef, type ReactNode } from "react";
import { ArrowLeft, Check, ChevronDown, MapPin } from "lucide-react";
import styles from "./experience.module.css";

interface ShopPoint {
  cardId: string;
  shopName: string;
  pointLabel: string;
  href?: string;
}

interface AgentExperienceLayoutProps {
  title: string;
  selected: ShopPoint;
  points: ShopPoint[];
  overviewHref: string;
  children: ReactNode;
}

/** 仅切换点位地址，实际体验由用户在下方的任务区开始。 */
export function AgentExperienceLayout({ title, selected, points, overviewHref, children }: AgentExperienceLayoutProps) {
  const pathname = usePathname();
  const params = useSearchParams();
  const search = params?.toString() ?? "";
  const menu = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);

  /** 收起点位列表并恢复键盘焦点。 */
  function closeMenu(): void {
    if (menu.current) menu.current.open = false;
    trigger.current?.focus({ preventScroll: true });
  }

  return (
    <div className="b-workspace-page">
      <header className="b-page-header">
        <h1>{title}</h1>
        <Link replace className="b-button-secondary" href={overviewHref}>
          <ArrowLeft size={16} aria-hidden="true" />返回工作台
        </Link>
      </header>
      <section className={styles.context} aria-label="当前点位">
        <div className={styles.location}>
          <MapPin size={19} aria-hidden="true" />
          <span>当前点位</span>
          <strong><Link replace href={overviewHref}>
            {selected.shopName}
          </Link> · {selected.pointLabel}</strong>
        </div>
        {points.length > 1 && <details
          ref={menu}
          className={styles.switcher}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") closeMenu();
          }}
        >
          <summary ref={trigger}>
            切换点位 <ChevronDown size={14} aria-hidden="true" />
          </summary>
          <nav className={styles.options} aria-label="可用点位">
            {points.map((point) => {
              const current = point.cardId === selected.cardId;
              const query = new URLSearchParams(search);
              query.set("card", point.cardId);
              if (!current) query.delete("job");
              const href = query.size ? `${pathname}?${query}` : pathname;
              return (
                <Link
                  key={point.cardId}
                  href={point.href ?? href}
                  scroll={false}
                  aria-current={current ? "true" : undefined}
                  onClick={closeMenu}
                >
                  <span>{point.shopName} · {point.pointLabel}</span>
                  {current && <Check size={15} aria-hidden="true" />}
                </Link>
              );
            })}
          </nav>
        </details>}
      </section>
      {children}
    </div>
  );
}
