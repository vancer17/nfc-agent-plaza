/** 互联操作的原生弹窗。确认、等待和错误均保留在同一上下文，避免跳出工作台。 */
"use client";

import { X } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type JSX, type ReactNode } from "react";
import { LinkError, message } from "./client";
import styles from "./federation.module.css";

/** 父级保存操作意图，不接触 DOM 内的口令字段。 */
interface DialogProps {
  title: string;
  close: () => void;
  children: ReactNode;
  submit?: (password: string, key: string, signal: AbortSignal) => Promise<void>;
  label?: string;
  password?: boolean;
  disabled?: boolean;
  danger?: boolean;
}

/** 提交时才读取口令。失败和卸载时清空，网络异常重试复用幂等键。 */
export function Dialog({ title, close, children, submit, label, password, disabled, danger }: DialogProps): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [key, setKey] = useState(/** 一次操作对应同一随机编号。 */ (): string => submit ? crypto.randomUUID() : "");
  const id = useId();
  useEffect(/** 打开时限制键盘焦点，切页时取消未完成请求。 */ () => {
    const current = dialog.current;
    current?.showModal();
    /** 释放原生对话框及关联请求。 */
    return (): void => { request.current?.abort(); current?.close(); };
  }, []);
  /** 只响应用户的明确确认，不接受外部链接自动提交。 */
  async function confirm(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!submit || busy || disabled || request.current) return;
    const field = event.currentTarget.elements.namedItem("currentPassword");
    const value = field instanceof HTMLInputElement ? field.value : "";
    if (field instanceof HTMLInputElement) field.value = "";
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setBusy(true);
    try {
      await submit(value, key, controller.signal);
      if (!controller.signal.aborted) close();
    } catch (error) {
      if (!controller.signal.aborted) {
        // 明确拒绝的命令已消耗幂等键。更正输入后视为新提交，超时则沿用原键。
        if (error instanceof LinkError && error.status >= 400 && error.status < 500)
          setKey(crypto.randomUUID());
        setError(message(error));
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <dialog ref={dialog} aria-labelledby={id} className={styles.dialog}
    onCancel={/** Esc 在请求提交期间不应触发重复变更。 */ (event): void => { event.preventDefault(); if (!busy) close(); }}>
    <form onSubmit={confirm} autoComplete="off">
      <header><h2 id={id}>{title}</h2>
        <button type="button" disabled={busy} onClick={close} aria-label="关闭窗口"><X size={18} /></button>
      </header>
      <div className={styles.body}>
        <fieldset disabled={busy}>{children}
          {password && <label>当前管理员密码<input type="password" required name="currentPassword"
            maxLength={128} autoComplete="current-password" placeholder="输入本人密码以确认操作" /></label>}
        </fieldset>
        {error && <p role="alert" className={styles.error}>{error}</p>}
      </div>
      {submit && <footer><button type="button" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className={danger ? styles.danger : styles.primary} disabled={busy || disabled}>
          {busy ? "正在处理…" : label}
        </button>
      </footer>}
    </form>
  </dialog>;
}
