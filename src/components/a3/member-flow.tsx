/** 两个入口共用的匿名会员卡。第一步选择频次，第二步确认后服务端才开卡。 */
"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, ChevronRight, Nfc, MapPin, Pencil } from "lucide-react";
import type { MemberCard, MemberResponse } from "@/domain/a3/member";
import styles from "./member.module.css";

interface FlowProps {
  cardId: string;
  shopId: string;
  shopName: string;
  pointLabel: string;
  surface: "tap" | "workspace";
  homeHref?: string;
  hidePoint?: boolean;
}

type Stage = "frequency" | "preference" | "card";

class MemberRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** 将暂时不可达、服务端拒绝和请求超时分别反馈到当前步骤。 */
async function requestCard(url: string, init: RequestInit, controller: AbortController): Promise<MemberResponse> {
  const deadline = window.setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, { ...init, credentials: "same-origin", cache: "no-store", signal: controller.signal });
    if (!response.ok) {
      const details = await response.json().catch(() => null);
      throw new MemberRequestError(typeof details?.error === "string" ? details.error : "暂时无法读取会员卡。", response.status);
    }
    return await response.json() as MemberResponse;
  } catch (error) {
    if (error instanceof MemberRequestError) throw error;
    throw new Error("连接暂时中断，请重试。");
  } finally {
    window.clearTimeout(deadline);
  }
}

/** 首次签发同店凭据时，在支持浏览器锁的设备上让并行打开的点位顺序读取。 */
async function loadCard(url: string, shopId: string, controller: AbortController): Promise<MemberResponse> {
  const read = () => requestCard(url, { method: "GET" }, controller);
  return navigator.locks
    ? navigator.locks.request("a3-member-" + shopId, { signal: controller.signal }, read)
    : read();
}

function joinedDate(iso: string) {
  return new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", day: "numeric", timeZone: "Asia/Shanghai" }).format(new Date(iso));
}

function CardFace({ shopName, pointLabel, member, hidePoint }: Pick<FlowProps, "shopName" | "pointLabel" | "hidePoint"> & { member: MemberCard | null }) {
  return <div className={styles.cardFace}>
    <div className={styles.cardHead}><span>匿名入会凭证</span><Nfc aria-hidden="true" size={23} /></div>
    <strong className={styles.shopName}>{shopName}</strong>
    <div className={styles.cardFoot}>{!hidePoint && <><MapPin aria-hidden="true" size={15} /><span>当前点位 · {pointLabel}</span></>}
      {member && <span className={styles.cardDate}>{joinedDate(member.joinedAt)}加入</span>}
    </div>
  </div>;
}

/** 父页面以 cardId 为 key，切换点位后先读取目标门店的会员状态。 */
export function MemberFlow({ cardId, shopId, shopName, pointLabel, surface, homeHref, hidePoint = false }: FlowProps) {
  const url = "/api/a3/cards/" + encodeURIComponent(cardId);
  const [data, setData] = useState<MemberResponse | null>(null);
  const [stage, setStage] = useState<Stage>("frequency");
  const [frequencyId, setFrequencyId] = useState("");
  const [preferenceId, setPreferenceId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [needsReload, setNeedsReload] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const pendingWrite = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const shouldFocus = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    loadCard(url, shopId, controller).then(result => {
      if (!active) return;
      setData(result);
      setStage(result.member ? "card" : "frequency");
      setFrequencyId(result.member?.current.frequency.id ?? "");
      setPreferenceId(result.member?.current.preference.id ?? "");
    }).catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : "暂时无法读取会员卡。");
    });
    return () => { active = false; controller.abort(); pendingWrite.current?.abort(); };
  }, [url, shopId, attempt]);

  useEffect(() => {
    if (shouldFocus.current && heading.current) {
      heading.current.focus({ preventScroll: true });
      shouldFocus.current = false;
    }
  }, [stage, data]);

  function move(next: Stage) {
    shouldFocus.current = true;
    setError("");
    setStage(next);
  }

  function reloadCard() {
    setError("");
    setNeedsReload(false);
    setData(null);
    setAttempt(value => value + 1);
  }

  async function save() {
    if (!data || !frequencyId || !preferenceId || pendingWrite.current || needsReload) return;
    const controller = new AbortController();
    pendingWrite.current = controller;
    setBusy(true);
    setError("");
    try {
      const member = data.member;
      const payload = { ruleVersion: data.rules.version, frequencyId, preferenceId, ...(member ? { revision: member.revision } : {}) };
      const result = await requestCard(url, {
        method: member ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }, controller);
      if (!result.member) throw new Error("还未收到开卡结果，请重试。");
      setData(result);
      move("card");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "暂时无法保存，请重试。");
      setNeedsReload(cause instanceof MemberRequestError && [401, 404, 409].includes(cause.status));
    } finally {
      pendingWrite.current = null;
      setBusy(false);
    }
  }

  function editCard(member: MemberCard) {
    setFrequencyId(member.current.frequency.id);
    setPreferenceId(member.current.preference.id);
    move("frequency");
  }

  const member = data?.member ?? null;
  const question = data && stage !== "card" ? data.rules[stage] : null;
  const returnHref = homeHref ?? (surface === "tap" ? "/t/" + encodeURIComponent(cardId) : "/agents/tap-member");
  const returnLabel = surface === "tap" ? "返回本店" : "返回门店列表";

  return <section className={styles.layout} aria-label="本店匿名会员卡">
    <aside className={styles.identity}><CardFace shopName={shopName} pointLabel={pointLabel} member={member} hidePoint={hidePoint} />
      <p>免登录完成入会登记。本次会话有效期内可回看和修改偏好；换设备或凭证过期后，原记录不会自动恢复。</p>
    </aside>
    <div className={styles.panel} aria-busy={busy || (!data && !error)}>
      {!data ? <div className={styles.notice}>
        {error ? <><p role="alert">{error}</p><button type="button" className={styles.secondary} onClick={reloadCard}>重新读取会员卡</button></>
          : <p role="status">正在读取会员卡…</p>}
      </div> : stage === "card" && member ? <>
        <div className={styles.successIcon}><Check size={22} aria-hidden="true" /></div>
        <h2 ref={heading} tabIndex={-1} className={styles.title}>已加入这家店</h2>
        <dl className={styles.answers}>
          <div><dt>{surface === "tap" ? "加入门店" : "入会点位"}</dt><dd>{surface === "tap" ? shopName : member.firstPointLabel}</dd></div>
          <div><dt>到店频次</dt><dd>{member.current.frequency.label}</dd></div>
          <div><dt>最看重的体验</dt><dd>{member.current.preference.label}</dd></div>
        </dl>
        <div className={styles.actions}>
          <button type="button" className={styles.primary} onClick={() => editCard(member)}><Pencil size={16} aria-hidden="true" />修改偏好</button>
          <Link className={styles.secondary} href={returnHref}>{returnLabel}</Link>
        </div>
      </> : question && <>
        <div className={styles.progress} aria-label={stage === "frequency" ? "第 1 题，共 2 题" : "第 2 题，共 2 题"}>
          <span>{stage === "frequency" ? "1" : "2"} / 2</span>
          <i /><i data-active={stage === "preference"} />
        </div>
        <h2 ref={heading} tabIndex={-1} className={styles.title}>{question.question}</h2>
        <div className={styles.choices} role="group" aria-label={question.question}>
          {question.options.map(option => {
            const selected = (stage === "frequency" ? frequencyId : preferenceId) === option.id;
            return <button type="button" key={option.id} className={styles.choice} aria-pressed={selected}
              disabled={busy || needsReload} onClick={() => {
                if (stage === "frequency") { setFrequencyId(option.id); move("preference"); }
                else { setPreferenceId(option.id); setError(""); }
              }}>
              <span>{option.label}</span>{selected ? <Check aria-hidden="true" size={17} /> :
                stage === "frequency" ? <ChevronRight aria-hidden="true" size={17} /> : <span className={styles.radio} aria-hidden="true" />}
            </button>;
          })}
        </div>
        {error && <p role="alert" className={styles.error}>{error}</p>}
        {needsReload ? <button type="button" className={styles.secondary} onClick={reloadCard}>重新读取会员卡</button> :
          stage === "preference" ? <div className={styles.actions}>
            <button type="button" className={styles.secondary} disabled={busy} onClick={() => move("frequency")}><ArrowLeft size={16} aria-hidden="true" />上一题</button>
            <button type="button" className={styles.primary} disabled={busy || !preferenceId} onClick={save}>
              {busy ? "保存中…" : member ? "保存修改" : "确认加入"}<ArrowRight size={16} aria-hidden="true" /></button>
          </div> : member && <button type="button" className={styles.secondary} onClick={() => move("card")}>取消修改</button>}
      </>}
    </div>
  </section>;
}
