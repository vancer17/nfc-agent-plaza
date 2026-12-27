/**
 * 门店评价平台列表和分店核对抽屉。只有明确确认的单个平台改动才进入整店草稿。
 * 解析原文和临时状态随抽屉销毁，试打开使用与顾客端相同的跳转规则。
 */
"use client";

import { useEffect, useRef, useState, type ReactElement } from "react";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { ReviewLaunchButton, ReviewLaunchGroup } from "@/components/a1/review-launch-button";
import { ConfirmDialog } from "@/components/merchant-shell/confirm-dialog";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import { REVIEW_PLATFORM_PRESETS, type ReviewPlatformPreset } from "@/config/review-platforms";
import { REVIEW_PLATFORM, ReviewTargetSchema, type Merchant, type ReviewTarget } from "@/domain/a1/schema";
import { reviewTargetIssue, SHOP_ENTRY_LIMITS } from "@/domain/shops";
import { errorText, SHOP_ENDPOINT, shopRequest } from "./shop-admin";
import layout from "./entry-editor.module.css";
import styles from "./stores.module.css";
import binding from "./review-bindings.module.css";

const platforms = new Set<string>(Object.values(REVIEW_PLATFORM));

/** 固定平台走分享解析，其他已配置的历史平台单独维护。 */
export function supportsBinding(platform: string): boolean {
  return platforms.has(platform);
}

const presets = REVIEW_PLATFORM_PRESETS.filter(/** 预设配置决定列表顺序与名称。 */ item => supportsBinding(item.id));

/** 抽屉始终读取当前整店草稿，只在同平台重新添加时查找正式版本的标识。 */
interface BindingProps {
  merchant: Merchant;
  savedTargets?: ReviewTarget[];
  invalidPlatform?: string;
  onMore?: () => void;
  onDismiss: () => void;
  onApply: (targets: ReviewTarget[]) => void;
}

/** 重新验证可直接提交上次绑定的地址，普通改绑保留空输入。 */
interface Selection {
  preset: ReviewPlatformPreset;
  recheck?: ReviewTarget;
}

/** 改写输入后撤销上次候选。粘贴触发延迟解析，手动操作立即执行。 */
interface BindingInput {
  text: string;
  resolve?: "paste" | "now";
  error?: string;
  candidate?: ReviewTarget;
}

/** 地址和店名仅做文字差异提示，不凭名称相似度认定同一分店。 */
function comparison(value: string): string {
  return value.normalize("NFKC").replace(/[\s\p{P}]/gu, "").toLowerCase();
}

/** 登录拦截、资料缺失与不一致均需提醒经营者试打开核对分店。 */
function branchWarning(merchant: Merchant, target: ReviewTarget): string {
  const reasons: string[] = [];
  if (target.needsConfirmation) reasons.push("平台未能验证此门店");
  if (!target.storeAddress || !merchant.address.trim()) reasons.push("地址信息不完整");
  else if (comparison(target.storeAddress) !== comparison(merchant.address)) reasons.push("地址与当前门店不一致");
  else if (!target.storeName) reasons.push("未获取到分店名称");
  else if (comparison(target.storeName) !== comparison(merchant.name)) reasons.push("名称与当前门店不一致");
  return reasons.length ? reasons.join("，") + "。请试打开并核对分店。" : "";
}

/** 标明实际落点，历史链接与仅支持 App 的平台不承诺可直达写评价页。 */
function Destination({ target, invalid = false }: { target: ReviewTarget; invalid?: boolean }): ReactElement {
  const review = target.targetType === "review" && target.reviewAppUrl;
  const label = review ? "写评价页" : target.poiId ? "门店页" : "网页链接";
  return <span className={styles.status} data-state={invalid ? "draft" : review ? "active" : undefined}>
    {invalid ? "链接无效" : label + (target.webUrl ? "" : " · 仅 App")}
  </span>;
}

/** 对照分享资料和整店草稿，原生试打开失败时仍保留分店预览。 */
function BranchPreview({ merchant, target, current, retained }: {
  merchant: Merchant;
  target: ReviewTarget;
  current?: ReviewTarget;
  retained: boolean;
}): ReactElement {
  const preview = useRef<HTMLElement>(null);
  const warning = branchWarning(merchant, target);
  useEffect(/** 解析成功后收起手机键盘，定位待核对的分店。 */ () => {
    preview.current?.focus();
  }, []);

  return <section className={binding.preview} ref={preview} tabIndex={-1} aria-label="核对分店">
    <div className={styles.actions}>
      <h3>{target.storeName || "未获取到分店名称"}</h3>
      <Destination target={target} />
    </div>
    <p>{target.storeAddress || "未获取到分店地址"}</p>
    <p className={layout.note}>门店 ID {target.poiId}</p>
    {retained && <p className={layout.note}>缺失的资料沿用上次分享。</p>}
    <p className={binding.local}>当前门店 · {merchant.name} · {merchant.address || "未填写地址"}</p>
    {current && current.poiId !== target.poiId &&
      <p className={layout.note}>将替换原绑定 · {current.storeName || current.poiId || current.webUrl || current.appUrl}</p>}
    {warning && <p role="alert" className={layout.warning}>{warning}</p>}
    <ReviewLaunchButton target={target} label="试打开" className="b-button-secondary" />
  </section>;
}

/** 在分享内容发生变化或退出时取消定时和网络请求，迟到响应不能覆盖新输入。 */
function useBindingInput(shopId: string, recheck?: ReviewTarget) {
  const text = recheck?.webUrl || recheck?.appUrl || "";
  const [input, setInput] = useState<BindingInput>({ text, resolve: text ? "now" : undefined });
  useEffect(/** 每次解析只对应一份原文，校验服务端候选后才提供试打开。 */ () => {
    if (!input.resolve) return;
    if (input.resolve === "paste") {
      const timer = window.setTimeout(/** 输入稳定后显示解析状态并只发一次请求。 */ () => {
        setInput({ text: input.text, resolve: "now" });
      }, 350);
      return /** 用户改写或主动解析时跳过自动触发。 */ () => window.clearTimeout(timer);
    }
    const controller = new AbortController();
    const timeout = window.setTimeout(/** 对网络中断给出可重试的提示。 */ () => controller.abort(), 15000);
    let cancelled = false;

    /** 商户接口仅解析临时输入，不直接保存门店。 */
    async function resolve(): Promise<void> {
      try {
        const result = await shopRequest<{ target: unknown }>(
          SHOP_ENDPOINT + "/" + encodeURIComponent(shopId) + "/review-targets/resolve",
          { method: "POST", body: JSON.stringify({ text: input.text }), signal: controller.signal },
        );
        if (cancelled) return;
        const parsed = ReviewTargetSchema.safeParse(result.target);
        if (!parsed.success || !parsed.data.poiId || !supportsBinding(parsed.data.platform) || reviewTargetIssue(parsed.data)) {
          throw new Error("未能确认门店入口，请重新分享门店链接。");
        }
        setInput({ text: input.text, candidate: parsed.data });
      } catch (error) {
        if (cancelled) return;
        setInput({ text: input.text, error: controller.signal.aborted ? "解析超时，请重试。" : errorText(error) });
      }
    }

    const timer = window.setTimeout(resolve, 0);
    return /** 清除尚未发出的请求，并忽略上次解析的迟到结果。 */ () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [input, shopId]);

  return [input, setInput] as const;
}

/** 单次绑定独立于平台列表。跨平台分享必须主动切换，同平台改绑原位替换。 */
function BindingEditor({ merchant, savedTargets, selection, onBack, onDismiss, onApply }: BindingProps & {
  selection: Selection;
  onBack: () => void;
}): ReactElement {
  const [preset, setPreset] = useState(selection.preset);
  const [input, setInput] = useBindingInput(merchant.id, selection.recheck);
  const source = useRef<HTMLTextAreaElement>(null);
  const { reviewTargets } = merchant;
  const current = reviewTargets.find(/** 用已选平台确定替换对象。 */ item => item.platform === preset.id);
  const candidate = input.candidate;
  const mismatch = candidate && candidate.platform !== preset.id && presets.find(/** 允许切换到实际识别的平台。 */ item =>
    item.id === candidate.platform);
  const sameStore = current && current.poiId && current.poiId === candidate?.poiId && !mismatch;
  const target = sameStore && candidate ? { ...candidate, storeName: candidate.storeName ?? current.storeName,
    storeAddress: candidate.storeAddress ?? current.storeAddress } : candidate;
  const retained = target?.storeName !== candidate?.storeName || target?.storeAddress !== candidate?.storeAddress;
  const full = !current && reviewTargets.length >= SHOP_ENTRY_LIMITS.maxPlatforms;
  const verify = selection.recheck?.platform === preset.id;
  const title = (verify ? "重新验证" : current ? "改绑" : "绑定") + preset.name;
  useEffect(/** 主动绑定后可直接粘贴，自动验证无需弹出移动键盘。 */ () => {
    if (!selection.recheck) source.current?.focus();
  }, [selection.recheck]);

  /** 核对按钮是唯一确认动作。保留稳定标识和其他草稿记录，不写入临时标记。 */
  function confirm(): void {
    if (!target || mismatch || full) return;
    const original = current ?? savedTargets?.find(/** 保存前先解绑再添加也沿用原标识。 */ item => item.platform === preset.id);
    const confirmed = { ...target, id: original?.id ?? target.id, verifiedAt: new Date().toISOString() };
    delete confirmed.needsConfirmation;
    onApply(current ? reviewTargets.with(reviewTargets.indexOf(current), confirmed) : [...reviewTargets, confirmed]);
  }

  return <EditorDrawer title={title} onDismiss={onDismiss} dirty={Boolean(input.text)} cancelLabel="取消"
    onApply={target && !mismatch && !full ? confirm : undefined} applyLabel={current ? "确认改绑" : "确认绑定"}>
    <div className={binding.form} aria-busy={Boolean(input.resolve)}>
      <button type="button" className={styles.textAction} onClick={onBack}>
        <ArrowLeft size={15} aria-hidden="true" />返回平台列表
      </button>
      <label className={styles.field}>门店分享内容
        <textarea ref={source} rows={3} value={input.text} aria-invalid={Boolean(input.error || mismatch)}
          placeholder={"粘贴" + preset.name + "门店链接或整段分享文案"}
          onChange={/** 粘贴与手机自动填入后解析，短暂停顿避免重复发送。 */ event => {
            const text = event.target.value;
            const pasted = event.nativeEvent instanceof InputEvent && event.nativeEvent.inputType === "insertFromPaste";
            setInput({ text, resolve: text.trim() && (pasted || text.includes("://")) ? "paste" : undefined });
          }} />
      </label>
      <div className={styles.actions}>
        <button type="button" className={target ? styles.textAction : "b-button-secondary"}
          disabled={!input.text.trim() || input.resolve === "now"}
          onClick={/** 立即解析或重试原文。 */ () => setInput({ text: input.text, resolve: "now" })}>
          {input.resolve === "now" ? "解析中…" : target || input.error ? "重新解析" : "解析链接"}
        </button>
        {input.text && <button type="button" className={styles.textAction}
          onClick={/** 清除原文和解析结果，重新选择分店。 */ () => {
            setInput({ text: "" });
            source.current?.focus();
          }}>清空</button>}
      </div>
      {input.error && <p role="alert" className={binding.error}>{input.error}</p>}
      {mismatch ? <div className={layout.warning}>
        <p role="alert">这是{mismatch.name}的链接，当前正在配置{preset.name}。</p>
        <button type="button" className={styles.textAction}
          onClick={/** 保留已解析的结果，切换后重新计算已有绑定及容量。 */ () => setPreset(mismatch)}>
          切换到{mismatch.name}
        </button>
      </div> : full ? <p className={layout.warning} role="alert">评价平台数量已达上限，请先解绑一个平台。</p> :
        target && <BranchPreview merchant={merchant} target={target} current={current} retained={retained} />}
    </div>
  </EditorDrawer>;
}

/** 四个平台按固定顺序展示，已有配置可试打开、重新验证、改绑或解绑。 */
export function ReviewBindings(props: BindingProps): ReactElement {
  const { merchant, invalidPlatform, onApply, onDismiss, onMore } = props;
  const targets = merchant.reviewTargets;
  const [selection, setSelection] = useState<Selection>();
  const [removing, setRemoving] = useState<ReviewTarget>();
  const invalid = useRef<HTMLButtonElement>(null);
  const full = targets.length >= SHOP_ENTRY_LIMITS.maxPlatforms;
  useEffect(/** 从整店校验返回时聚焦失效记录。 */ () => {
    invalid.current?.focus();
  }, [invalidPlatform]);

  if (selection) return <BindingEditor {...props} selection={selection}
    onBack={/** 放弃单次解析并回到列表，不触碰整店草稿。 */ () => setSelection(undefined)} />;

  return <EditorDrawer title="第三方评价平台" onDismiss={onDismiss}>
    <ReviewLaunchGroup>
      <div className={binding.list}>
        {presets.map(/** 找到当前分店后再决定绑定状态和可用操作。 */ preset => {
          const target = targets.find(/** 每个平台只保留一条记录。 */ item => item.platform === preset.id);
          const issue = target && reviewTargetIssue(target);
          const label = target ? "改绑" : "绑定";
          return <section className={binding.row} key={preset.id} aria-label={preset.name}>
            <div className={binding.title}>
              <div className={styles.actions}>
                <h3>{preset.name}</h3>
                {target && <Destination target={target} invalid={Boolean(issue)} />}
              </div>
              <button type="button" ref={invalidPlatform === preset.id ? invalid : undefined}
                className={target ? styles.textAction : "b-button-secondary"} disabled={!target && full}
                aria-label={label + preset.name}
                onClick={/** 只打开所选平台的绑定界面。 */ () => setSelection({ preset })}>{label}</button>
            </div>
            {target && <>
              <p className={binding.summary}>{target.storeName || (target.poiId ? "门店 ID " + target.poiId : target.webUrl)}
                {target.storeAddress && " · " + target.storeAddress}</p>
              {issue ? <p className={binding.error} role="alert">{issue.message}</p> :
                target.poiId && !target.verifiedAt && <p className={layout.note}>请重新验证分店。</p>}
              <div className={binding.actions}>
                {!issue && <ReviewLaunchButton target={target} label="试打开" className={styles.textAction} />}
                <button type="button" className={styles.textAction} aria-label={"重新验证" + preset.name}
                  onClick={/** 从标准网页或仅 App 的原生地址恢复核对。 */ () => setSelection({ preset, recheck: target })}>
                  重新验证
                </button>
                <button type="button" className={styles.subtleDanger} aria-label={"解绑" + preset.name}
                  onClick={/** 解绑前明确告知保存后生效。 */ () => setRemoving(target)}>解绑</button>
              </div>
            </>}
          </section>;
        })}
        {onMore && <button type="button" className={binding.more} onClick={onMore}>
          更多平台<ChevronRight size={16} aria-hidden="true" />
        </button>}
      </div>
      {full && <p className={layout.note}>评价平台数量已达上限，请先解绑一个平台。</p>}
    </ReviewLaunchGroup>
    {removing && <ConfirmDialog title={"解绑" + removing.displayName + "？"} confirmLabel="确认解绑"
      onCancel={/** 保留当前分店与列表。 */ () => setRemoving(undefined)}
      onConfirm={/** 只移除指定的绑定，保留其他平台及顺序。 */ () => onApply(targets.toSpliced(targets.indexOf(removing), 1))}>
      保存门店后，顾客将无法从到店评价打开{removing.storeName || removing.displayName}。
    </ConfirmDialog>}
  </EditorDrawer>;
}
