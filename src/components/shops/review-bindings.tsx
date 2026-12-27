/**
 * 门店管理中的第三方分店绑定。分享原文仅用于解析，核对前不替换抽屉里的原有配置。
 * 试打开与顾客端复用同一跳转组件，不直接执行商户粘贴的地址。
 */
"use client";

import { useEffect, useRef, useState, type ReactElement } from "react";
import { ReviewLaunchButton, ReviewLaunchGroup } from "@/components/a1/review-launch-button";
import { REVIEW_PLATFORM, ReviewTargetSchema, type Merchant, type ReviewTarget } from "@/domain/a1/schema";
import { reviewTargetIssue, SHOP_ENTRY_LIMITS } from "@/domain/shops";
import { errorText, SHOP_ENDPOINT, shopRequest } from "./shop-admin";
import layout from "./entry-editor.module.css";
import styles from "./stores.module.css";
import binding from "./review-bindings.module.css";

const platforms = new Set<string>(Object.values(REVIEW_PLATFORM));

/** 内置门店平台走分享解析，其他预设与自定义平台由原表单编辑。 */
export function supportsBinding(platform: string): boolean {
  return platforms.has(platform);
}

/** 分店核对用整店草稿，平台列表包含本次抽屉中尚未应用的修改。 */
interface BindingProps {
  merchant: Merchant;
  targets: ReviewTarget[];
  invalidField?: string;
  onPendingChange: (pending: boolean) => void;
  onChange: (targets: ReviewTarget[]) => void;
}

/** 新增和定向改绑共用输入。修改分享内容时丢弃旧候选和核对状态。 */
interface BindingInput {
  text: string;
  previous?: ReviewTarget;
  loading?: boolean;
  error?: string;
  candidate?: ReviewTarget;
}

/** 地址和店名仅做文字差异提示，不凭名称相似度自动判定同一分店。 */
function comparison(value: string): string {
  return value.normalize("NFKC").replace(/[\s\p{P}]/gu, "").toLowerCase();
}

/** 提示资料缺失或不一致，始终由商户核对具体分店。 */
function branchWarning(merchant: Merchant, target: ReviewTarget): string {
  if (!target.storeAddress || !merchant.address.trim()) return "地址信息不完整，请试打开并核对分店。";
  if (comparison(target.storeAddress) !== comparison(merchant.address)) return "地址与当前门店不一致，请核对是否为同一分店。";
  if (!target.storeName) return "未获取到分店名称，请试打开并核对。";
  if (comparison(target.storeName) !== comparison(merchant.name)) return "名称与当前门店不一致，请核对分店。";
  return "";
}

/** 显示可用的最深入口和回退网页；旧平台链接不承诺直达评价。 */
function Destination({ target, invalid = false }: { target: ReviewTarget; invalid?: boolean }): ReactElement {
  const review = target.targetType === "review" && target.reviewAppUrl;
  return <div className={binding.destination}>
    <div className={styles.actions}>
      <h3>{target.displayName}</h3>
      <span className={styles.status} data-state={invalid ? "draft" : review ? "active" : undefined}>
        {invalid ? "链接无效" : review ? "写评价页" : target.poiId ? "门店页" : "网页链接"}
      </span>
    </div>
    {target.poiId && <>
      <strong>{target.storeName || "未获取到分店名称"}</strong>
      <p>{target.storeAddress || "未获取到分店地址"}</p>
      <small>门店 ID {target.poiId}{!invalid && review && " · 可切换到门店页"}</small>
    </>}
  </div>;
}

/** 核对时并列展示当前门店和平台分店；商户勾选确认后才能执行本次替换。 */
function Confirmation({ merchant, candidate, current, onConfirm }: {
  merchant: Merchant;
  candidate: ReviewTarget;
  current?: ReviewTarget;
  onConfirm: (target: ReviewTarget) => void;
}): ReactElement {
  const [checked, setChecked] = useState(false);
  const preview = useRef<HTMLElement>(null);
  const sameStore = current && current.poiId === candidate.poiId;
  const target = sameStore ? { ...candidate, storeName: candidate.storeName ?? current.storeName,
    storeAddress: candidate.storeAddress ?? current.storeAddress } : candidate;
  const retained = target.storeName !== candidate.storeName || target.storeAddress !== candidate.storeAddress;
  const warning = branchWarning(merchant, target);
  useEffect(/** 解析后定位预览，避免手机键盘遮住分店信息。 */ () => {
    preview.current?.focus();
  }, []);

  return <section className={binding.preview} ref={preview} tabIndex={-1} aria-label="核对分店">
    <Destination target={target} />
    {retained && <p className={layout.note}>缺失的分店资料沿用上次分享，请试打开核对。</p>}
    <div className={layout.note}>当前门店 · {merchant.name} · {merchant.address || "未填写门店地址"}</div>
    {warning && <p className={layout.warning} role="alert">{warning}</p>}
    {current && !sameStore && <p className={layout.note}>将替换原绑定 · {current.storeName || current.poiId || current.webUrl}</p>}
    <ReviewLaunchButton target={target} label="试打开" className="b-button-secondary" />
    <label className={layout.toggle}>
      <input type="checkbox" checked={checked}
        onChange={/** 核对只针对本次解析结果。 */ event => setChecked(event.target.checked)} />
      我已核对，确认是本店
    </label>
    <button type="button" className="b-button-primary" disabled={!checked}
      onClick={/** 只提交当前明确核对过的资料。 */ () => onConfirm(target)}>
      {current ? "确认改绑" : "确认绑定"}
    </button>
  </section>;
}

/** 解析或重新核对内置平台，一次只允许一条待确认分享，退出或改写时取消旧请求。 */
export function ReviewBindings({ merchant, targets, invalidField, onPendingChange, onChange }: BindingProps): ReactElement {
  const [input, setInput] = useState<BindingInput>();
  const source = useRef<HTMLTextAreaElement>(null);
  const request = useRef<AbortController | null>(null);
  const candidate = input?.candidate;
  const current = targets.find(/** 同一平台重复粘贴按改绑处理。 */ target => target.platform === candidate?.platform);

  /** 清除请求身份后再中止，避免网络晚返回覆盖下一次输入。 */
  function cancelRequest(): void {
    const active = request.current;
    request.current = null;
    active?.abort();
  }
  useEffect(/** 抽屉卸载后不再接收解析结果。 */ () => cancelRequest, []);

  /** 编辑原文或退出核对时不保留预览及勾选，防止错误绑定。 */
  function edit(next?: BindingInput): void {
    cancelRequest();
    setInput(next);
    onPendingChange(Boolean(next));
  }

  /** 只发送分享原文。校验服务端候选和目标平台后才允许试打开或提交。 */
  async function resolve(value: BindingInput): Promise<void> {
    const { text, previous } = value;
    edit({ text, previous, loading: true });
    const controller = new AbortController();
    request.current = controller;
    const timeout = window.setTimeout(/** 避免网络中断时一直等待。 */ () => controller.abort(), 15000);
    try {
      const result = await shopRequest<{ target: unknown }>(
        SHOP_ENDPOINT + "/" + encodeURIComponent(merchant.id) + "/review-targets/resolve",
        { method: "POST", body: JSON.stringify({ text }), signal: controller.signal },
      );
      if (request.current !== controller) return;
      const parsed = ReviewTargetSchema.safeParse(result.target);
      if (!parsed.success || !parsed.data.poiId || !supportsBinding(parsed.data.platform) || reviewTargetIssue(parsed.data)) {
        throw new Error("未能确认门店入口，请重新分享门店链接。");
      }
      const target = parsed.data;
      if (previous && previous.platform !== target.platform) {
        throw new Error("请使用" + previous.displayName + "的门店分享链接。");
      }
      if (targets.length >= SHOP_ENTRY_LIMITS.maxPlatforms &&
          !targets.some(/** 名额已满时仍可改绑。 */ item => item.platform === target.platform)) {
        throw new Error("评价平台数量已达上限，请先移除一个平台。");
      }
      setInput({ text, previous, candidate: target });
    } catch (error) {
      if (request.current !== controller) return;
      setInput({ text, previous, error: controller.signal.aborted ? "解析超时，请重试。" : errorText(error) });
    } finally {
      window.clearTimeout(timeout);
      if (request.current === controller) request.current = null;
    }
  }

  /** 保留同平台记录的标识和顺序。只有核对完成后才记录确认时间。 */
  function confirm(confirmed: ReviewTarget): void {
    const original = current ?? merchant.reviewTargets.find(/** 同一次编辑移除再添加也沿用旧标识。 */ item =>
      item.platform === confirmed.platform);
    const target = { ...confirmed, id: original?.id ?? confirmed.id, verifiedAt: new Date().toISOString() };
    onChange(current ? targets.with(targets.indexOf(current), target) : [...targets, target]);
    edit();
  }

  return <ReviewLaunchGroup>
    <div className={binding.form}>
      {input?.previous && <h3>改绑{input.previous.displayName}</h3>}
      <label className={styles.field}>门店分享内容
        <textarea ref={source} rows={3} value={input?.text ?? ""} aria-invalid={Boolean(input?.error)}
          placeholder="粘贴大众点评、美团或抖音的门店链接或整段分享文案"
          onChange={/** 改写原文后重置本次解析。 */ event => {
            const text = event.target.value;
            edit(text || input?.previous ? { text, previous: input?.previous } : undefined);
          }} />
      </label>
      {input?.error && <p role="alert" className={binding.error}>{input.error}</p>}
      <div className={styles.actions}>
        {!candidate && <button type="button" className="b-button-secondary" disabled={!input?.text.trim() || input.loading}
          onClick={/** 主动解析允许重复尝试同一份分享。 */ () => input && resolve(input)}>
          {input?.loading ? "解析中…" : "解析链接"}
        </button>}
        {input && <button type="button" className={styles.textAction}
          onClick={/** 保留原配置，回到平台列表。 */ () => edit()}>{input.previous ? "取消改绑" : "清空"}</button>}
      </div>
      {candidate && <Confirmation merchant={merchant} candidate={candidate} current={current} onConfirm={confirm} />}
    </div>
    {!input && targets.map(/** 已绑定和历史手动链接共享试打开、改绑和移除操作。 */ (target, index) => {
      if (!supportsBinding(target.platform)) return null;
      const field = target.platform + "-webUrl";
      const invalid = reviewTargetIssue(target);
      return <section className={binding.row} key={target.id} aria-label={target.displayName}>
        <Destination target={target} invalid={Boolean(invalid)} />
        {!target.poiId && <label className={styles.field}>{target.displayName}门店链接
          <input name={field} type="url" value={target.webUrl} aria-invalid={invalidField === field}
            onChange={/** 修改旧网页时不能沿用指向原分店的应用地址。 */ event => {
              const webUrl = event.target.value;
              const original = merchant.reviewTargets.find(/** 恢复原链接时保留已有配置。 */ item => item.id === target.id);
              onChange(targets.with(index, { ...target, webUrl, appUrl: original?.webUrl === webUrl ? original.appUrl : undefined }));
            }} />
        </label>}
        {!invalid && target.poiId && !target.verifiedAt && <p className={layout.warning}>尚未核对分店，请重新解析。</p>}
        <div className={binding.actions}>
          {!invalid && <ReviewLaunchButton target={target} label="试打开" className={styles.textAction} />}
          <button type="button" className={styles.textAction} name={target.platform + "-rebind"}
            onClick={/** 定向改绑只接受相同平台。 */ () => {
              edit({ text: "", previous: target });
              source.current?.focus();
            }}>改绑</button>
          <button type="button" className={styles.textAction}
            onClick={/** 使用已保存的标准网页地址重新解析。 */ () => {
              source.current?.focus();
              return resolve({ text: target.webUrl, previous: target });
            }}>重新解析</button>
          <button type="button" className={styles.subtleDanger}
            onClick={/** 仅移除抽屉内的局部记录。 */ () => onChange(targets.toSpliced(index, 1))}>移除</button>
        </div>
      </section>;
    })}
  </ReviewLaunchGroup>;
}
