/**
 * A1 顾客体验辅助主流程。
 *
 * 店内反馈支持评分分流、项目选择、AI 整理和顾客确认。
 * 平台入口独立于反馈流程，不读取评分、草稿或反馈内容。
 */
"use client";

import {
  ArrowLeft,
  Check,
  ChevronRight,
  ClipboardCheck,
  Globe,
  LoaderCircle,
  MessageSquareQuote,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Star,
  X,
} from "lucide-react";
import Link from "next/link";
import {
  useEffect,
  useId,
  useReducer,
  useRef,
  useState,
  type ChangeEvent,
  type MouseEvent,
  type ReactElement,
} from "react";
import { reviewSelectionKey, shopTagOptions, type ShopConfig } from "@/domain/shops";
import { catalogItemTypeLabel } from "@/domain/catalog-items";
import { ReviewLaunchButton, ReviewLaunchGroup } from "@/components/a1/review-launch-button";
import { ShopPhotoGallery } from "@/components/shops/store-gallery";
import { useStorefrontDialog } from "@/components/shops/storefront-dialog";
import { noteReviewLaunch, noteTaskScreen, recordTapOnce, restartVisit, sendVisit, startRating } from "@/lib/store-visit";
import { countGraphemes, DRAFT_MAX_LENGTH, NOTE_MAX_LENGTH } from "@/domain/a1/draft-text";
import {
  A1_SCREEN,
  createInitialA1FlowState,
  reduceA1Flow,
  type A1Screen,
} from "@/domain/a1/flow-state";
import {
  ReviewDraftResponseSchema,
  type CatalogItem,
  type Merchant,
  type NfcCard,
  type ReviewDraftRequest,
  type ReviewTarget,
} from "@/domain/a1/schema";
import { createAnonymousId } from "@/lib/anonymous-id";
import { REVIEW_FALLBACK_HASH, reviewLaunchLabel } from "@/lib/review-target";
import styles from "./experience-flow.module.css";

/** 面向顾客的可重试生成状态。 */
const GENERATION_UNAVAILABLE = "这次没能整理反馈，你填写的内容还在。";
const REWRITE_UNAVAILABLE = "这次没能换出新版本，已保留当前文字。";
const UNCHANGED_DRAFT = "这次生成的内容与已有版本相同，已保留当前文字。";

/** 窄屏时为步骤标题和右侧图标预留足够空间。 */
const STEP_HEADING = "text-[clamp(1.375rem,6.5vw,1.875rem)] leading-tight font-black tracking-[-0.04em] text-balance text-stone-950";

/** A1 主流程的页面输入。 */
export interface ExperienceFlowProps {
  /** 当前 NFC 卡片。 */
  card: NfcCard;
  shop: ShopConfig;
  taskSource?: "directory";
  homeHref?: string;
  customer?: boolean;
}

/** 单个星级选择按钮属性。 */
interface RatingChoiceProps {
  /** 当前按钮对应的 1–5 星值。 */
  value: number;
  /** 当前已选评分。 */
  selectedRating: number | null;
  /** 是否禁用交互。 */
  disabled: boolean;
  /** 选择评分回调。 */
  onSelect: (rating: number) => void;
}

/** 单个项目选择按钮属性。 */
interface ItemChoiceProps {
  /** 项目配置。 */
  item: CatalogItem;
  /** 当前是否已选择。 */
  selected: boolean;
  /** 选择或取消项目回调。 */
  onSelect: (itemId: string) => void;
}

/** 单个标签选择按钮属性。 */
interface TagChoiceProps {
  /** 稳定标签标识。 */
  tagId: string;
  /** 当前场景展示标签。 */
  label: string;
  /** 当前是否已选择。 */
  selected: boolean;
  /** 选择或取消标签回调。 */
  onToggle: (tagId: string) => void;
}

/** 平台入口只依赖触点和门店公开的平台链接。 */
interface PlatformEntryProps {
  cardId: string;
  targets: ReviewTarget[];
}

/** 多平台列表在顾客主动打开时挂载。 */
interface PlatformSheetProps extends PlatformEntryProps {
  onDismiss: () => void;
}

/** 页面顶部摘要属性。 */
interface FlowHeaderProps {
  /** 当前 NFC 卡片。 */
  card: NfcCard;
  /** 当前商户。 */
  merchant: Merchant;
  /** 当前业务阶段。 */
  screen: A1Screen;
  homeHref?: string;
  customer?: boolean;
}

/** 星级按钮的可点击选择器。 */
function RatingChoice({
  value,
  selectedRating,
  disabled,
  onSelect,
}: RatingChoiceProps) {
  const selected = selectedRating !== null && value === selectedRating;

  /** 将按钮点击转换为评分选择。 */
  function handleClick(): void {
    onSelect(value);
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={disabled}
      aria-label={`${value} 星`}
      aria-pressed={selected}
      className={`flex size-12 items-center justify-center rounded-2xl border transition ${
        selected
          ? "border-amber-400 bg-amber-100 text-amber-700 shadow-sm"
          : "border-stone-900/10 bg-white/70 text-slate-500 hover:border-amber-300 hover:text-amber-500"
      } disabled:opacity-50`}
    >
      <Star
        aria-hidden="true"
        className={`size-7 ${selected ? "fill-current" : ""}`}
      />
    </button>
  );
}

/** 评价项目选择按钮。 */
function ItemChoice({ item, selected, onSelect }: ItemChoiceProps) {
  /** 将项目按钮点击转换为选择事件。 */
  function handleClick(): void {
    onSelect(item.id);
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-pressed={selected}
      className={`w-full rounded-2xl border p-4 text-left transition ${
        selected
          ? "border-blue-500/40 bg-blue-50 ring-2 ring-blue-500/10"
          : "border-stone-900/10 bg-white/65 hover:border-blue-400/40"
      }`}
    >
      <span className="flex items-start justify-between gap-4">
        <span>
          <span className="block font-bold text-stone-950">{item.name}</span>
          <span className="mt-1 block text-xs leading-5 text-stone-500">
            {item.description}
          </span>
        </span>
        <span
          className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border ${
            selected
              ? "border-blue-600 bg-blue-600 text-white"
              : "border-stone-300 text-transparent"
          }`}
        >
          <Check aria-hidden="true" className="size-3.5" />
        </span>
      </span>
    </button>
  );
}

/** 体验标签选择按钮。 */
function TagChoice({ tagId, label, selected, onToggle }: TagChoiceProps) {
  /** 将标签按钮点击转换为切换事件。 */
  function handleClick(): void {
    onToggle(tagId);
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-pressed={selected}
      className={`flex min-h-11 items-center gap-2 rounded-full border px-4 py-2 text-sm font-bold transition ${
        selected
          ? "border-blue-600 bg-blue-600 text-white"
          : "border-stone-900/12 bg-white/75 text-stone-700 hover:border-blue-400/40"
      }`}
    >
      {selected ? <Check aria-hidden="true" className="size-3.5" /> : null}
      {label}
    </button>
  );
}

/** 按实际跳转目的地命名按钮，只记录顾客主动尝试打开的平台。 */
function PlatformButton({ cardId, target }: { cardId: string; target: ReviewTarget }): ReactElement {
  /** 打开平台不触发评分或提交反馈。 */
  function handleLaunch(): void {
    noteReviewLaunch(cardId, target.platform);
  }

  return (
    <ReviewLaunchButton
      target={target}
      label={reviewLaunchLabel(target)}
      className="secondary-button w-full justify-between gap-3 text-left text-sm text-blue-700 [overflow-wrap:anywhere]"
      onLaunch={handleLaunch}
    />
  );
}

/** 复用门店原生弹窗的焦点约束、返回手势以及关闭后的焦点归还。 */
function PlatformSheet({ cardId, targets, onDismiss }: PlatformSheetProps): ReactElement {
  const { dialogProps, dismiss } = useStorefrontDialog(onDismiss, true, REVIEW_FALLBACK_HASH);
  const titleId = useId();

  return (
    <dialog
      {...dialogProps}
      aria-labelledby={titleId}
      className={styles.platformSheet}
    >
      <div className="p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <div className="flex items-center justify-between gap-3">
          <h2 id={titleId} className="text-xl font-bold">选择评价平台</h2>
          <button type="button" aria-label="关闭平台选择" className="grid size-11 place-items-center rounded-full bg-slate-100 text-slate-600 hover:bg-slate-200" onClick={dismiss}>
            <X aria-hidden="true" className="size-5" />
          </button>
        </div>
        <div className="mt-4 grid gap-3">
          <ReviewLaunchGroup>
            {targets.map(
              /** 跳转受限时，备用入口留在所选平台下方。 */
              (target: ReviewTarget): ReactElement => <PlatformButton key={target.id} cardId={cardId} target={target} />,
            )}
          </ReviewLaunchGroup>
        </div>
      </div>
    </dialog>
  );
}

/** 所有评分和步骤共用一个入口，单平台直接打开，未配置时不占空间。 */
function PlatformEntry({ cardId, targets }: PlatformEntryProps): ReactElement | null {
  const [open, setOpen] = useState(false);
  if (!targets.length) return null;

  /** 部分触摸浏览器点击按钮后不自动聚焦，先标记返回焦点。 */
  function showPlatforms(event: MouseEvent<HTMLButtonElement>): void {
    event.currentTarget.focus({ preventScroll: true });
    setOpen(true);
  }

  /** 关闭面板时保留顾客正在填写的内容。 */
  function hidePlatforms(): void {
    setOpen(false);
  }

  return (
    <section aria-label="平台评价" className="surface-card grid grid-cols-1 items-center gap-3 p-4 sm:grid-cols-2 sm:p-5">
      <div>
        <p className="flex items-center gap-2 text-base font-bold text-slate-900">
          <Globe aria-hidden="true" className="size-5 text-blue-600" />
          平台评价
        </p>
        <p className="mt-1 text-xs leading-5 text-slate-600">在平台自行填写，店内反馈不会同步。</p>
      </div>
      {targets.length === 1 ? (
        <PlatformButton cardId={cardId} target={targets[0]} />
      ) : (
        <button type="button" aria-haspopup="dialog" onClick={showPlatforms}
          className="secondary-button w-full justify-between gap-3 text-sm text-blue-700">
          选择评价平台 <ChevronRight aria-hidden="true" className="size-4" />
        </button>
      )}
      {open && targets.length > 1 && <PlatformSheet cardId={cardId} targets={targets} onDismiss={hidePlatforms} />}
    </section>
  );
}

/** 展示当前商户、触点和流程阶段。 */
function FlowHeader({ card, merchant, screen, homeHref, customer }: FlowHeaderProps) {
  const stepIndex = {
    [A1_SCREEN.RATING]: 1,
    [A1_SCREEN.DETAILS]: 2,
    [A1_SCREEN.DRAFT]: 3,
    [A1_SCREEN.PRIVATE_FEEDBACK]: 2,
    [A1_SCREEN.SUBMITTED]: 3,
  } satisfies Record<A1Screen, number>;

  return (
    <>
      {!customer && (
        <div className="flex items-center justify-between gap-3 px-1">
          <Link
            href={homeHref ?? `/t/${card.cardId}`}
            className="inline-flex shrink-0 items-center gap-2 text-sm font-bold text-stone-600"
          >
            <ArrowLeft aria-hidden="true" className="size-4" />
            {homeHref ? "返回本店" : "返回卡片"}
          </Link>
          <div className="min-w-0 text-right">
            <p className="truncate text-sm font-black text-stone-950">{merchant.name}</p>
            {card.pointType !== "online" && <p className="mt-0.5 truncate text-xs text-stone-500">{card.pointLabel}</p>}
          </div>
        </div>
      )}
      <PlatformEntry cardId={card.cardId} targets={merchant.reviewTargets} />
      <div className="flex items-center justify-between gap-2 px-1">
        <span className="inline-flex items-center gap-2 text-base font-bold text-slate-900">
          <MessageSquareQuote aria-hidden="true" className="size-5 text-blue-600" />
          店内反馈
        </span>
        <span aria-live="polite" className="rounded-full border border-blue-100 bg-white px-3 py-1 text-xs font-semibold text-slate-600">
          第 {stepIndex[screen]} 步 / 共 3 步
        </span>
      </div>
    </>
  );
}

/** 随顾客刚选的体验或项目提示一件可回忆的小事。 */
function customerNotePrompt(
  item: CatalogItem | null,
  tagLabel?: string,
): string {
  if (tagLabel) {
    if (tagLabel === "服务友好" || tagLabel === "服务响应快") {
      return "和工作人员打交道时，哪句话或哪个举动让你印象深？";
    }
    return `你选了「${tagLabel}」，是哪个细节让你这么觉得？`;
  }
  if (item) return `关于${catalogItemTypeLabel(item)}「${item.name}」，你最记得哪个细节？`;
  return "这次到店，哪件事让你印象最深？";
}

/** A1 顾客端完整体验流程。 */
export function ExperienceFlow({ card, shop, homeHref, customer = false, taskSource }: ExperienceFlowProps) {
  const Heading = customer ? "h2" : "h1";
  const { merchant } = shop;
  // 有全店标签时任意项目均可评价，否则只列出具有已启用标签的项目。
  const scopes = new Set<string | null>();
  for (const fact of shop.facts) if (fact.enabled) scopes.add(fact.itemId);
  const itemRequired = !scopes.has(null);
  const items = itemRequired ? shop.items.filter(
    /** 过滤缺少评价选项的项目，门店首页仍展示完整清单。 */
    (item: CatalogItem): boolean => scopes.has(item.id),
  ) : shop.items;
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const inFlightSave = useRef(false);
  const [state, dispatch] = useReducer(
    reduceA1Flow,
    createInitialA1FlowState(),
  );
  const [privateText, setPrivateText] = useState("");
  const [generationRound, setGenerationRound] = useState(1);
  const [replaceEditedVersion, setReplaceEditedVersion] = useState(false);
  const requestController = useRef<AbortController | null>(null);
  const errorPanel = useRef<HTMLDivElement>(null);
  const feedbackError = saveError || (!saving && state.error);
  useEffect(/** 长项目列表和手机小屏下，整理或保存失败的提示应在可见区域内。 */ (): void => {
    if (feedbackError) errorPanel.current?.scrollIntoView?.({ block: "nearest" });
  }, [feedbackError]);
  const selectedItem =
    items.find(
      /** 读取顾客当前选择的具体评价项目。 */
      (item) => item.id === state.itemId,
    ) ?? null;
  const availableTags = shopTagOptions(shop, state.itemId);
  const lastTagId = state.selectedTagIds.at(-1);
  const lastTagLabel = availableTags.find((option) => option.tagId === lastTagId)?.label;
  const customerNote = state.customerNote.trim();

  useEffect(
    /** 页面卸载时取消尚未完成的草稿请求。 */
    () =>
      /** 中止当前浏览器请求，避免卸载后继续等待。 */
      () => {
        requestController.current?.abort();
        requestController.current = null;
      },
    [],
  );

  // 同一标签刷新会回到评分页，只有已真正开始的任务才观察这一步。
  useEffect(() => { noteTaskScreen(card.cardId, "rating", false, taskSource); }, [card.cardId, taskSource]);

  /** 记录评分并进入高分或低分分支。 */
  function handleSelectRating(rating: number): void {
    dispatch({ type: "SELECT_RATING", rating });
    startRating(card.cardId);
    noteTaskScreen(card.cardId, rating >= 3 ? "details" : "private_feedback", true, taskSource);
    setSaveError("");
    setPrivateText("");
    setGenerationRound(1);
  }

  /** 选择或取消评价项目并清空旧评价项。 */
  function handleSelectItem(itemId: string): void {
    const nextItemId = state.itemId === itemId ? null : itemId;
    dispatch({ type: "SELECT_ITEM", itemId: nextItemId });

  }

  /** 切换一个体验标签并同步匿名信号。 */
  function handleToggleTag(tagId: string): void {
    dispatch({ type: "TOGGLE_TAG", tagId });
  }

  /** 调用服务端生成草稿；换一版与首次生成共用同一受控入口。 */
  async function generateDraft(isRegeneration: boolean): Promise<void> {
    if (
      state.rating === null ||
      state.rating < 3 ||
      state.selectedTagIds.length === 0 ||
      state.busy || requestController.current
    ) {
      return;
    }
    if (isRegeneration && generationRound >= 3) return;

    const variation = isRegeneration
      ? Math.min(generationRound + 1, 3)
      : generationRound;

    const requestId = createAnonymousId();
    const requestBody: ReviewDraftRequest = {
      type: "review_draft",
      requestId,
      payload: {
        cardId: card.cardId,
        selectionKey: reviewSelectionKey(shop, state.itemId, state.selectedTagIds),
        score: state.rating,
        itemId: state.itemId,
        tagIds: state.selectedTagIds,
        ...(customerNote ? { customerNote } : {}),
        ...(isRegeneration ? { previousDraft: state.editableText } : {}),
        variation,
      },
    };
    setSaveError("");
    dispatch({ type: "GENERATE_START" });

    const controller = new AbortController();
    requestController.current = controller;
    const timeout = window.setTimeout(
      /** 在网络请求超过客户端上限时取消请求。 */
      () => controller.abort(),
      8_500,
    );

    try {
      const response = await fetch("/api/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
      const raw: unknown = await response.json();
      if (requestController.current !== controller) return;
      if (controller.signal.aborted) throw new Error("Generation timed out");

      if (response.status === 503 && raw && typeof raw === "object" && "code" in raw &&
          raw.code === "model_not_configured" && "error" in raw && typeof raw.error === "string") {
        dispatch({ type: "GENERATE_ERROR", message: raw.error +
          (isRegeneration ? "已保留当前文字。" : "已保留你的选择和原话。") });
        return;
      }
      if (response.status >= 400 && response.status < 500 && raw && typeof raw === "object") {
        if ("code" in raw && raw.code === "unchanged_draft" && isRegeneration) {
          dispatch({ type: "GENERATE_ERROR", message: UNCHANGED_DRAFT });
          return;
        }
        if ("error" in raw && typeof raw.error === "string" && raw.error.trim()) {
          dispatch({ type: "GENERATE_ERROR", message: raw.error });
          return;
        }
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const parsed = ReviewDraftResponseSchema.safeParse(raw);
      if (!parsed.success || parsed.data.requestId !== requestId || parsed.data.fallback || !parsed.data.text.trim()) {
        throw new Error("Invalid draft response");
      }
      const nextDraft = parsed.data;
      if (isRegeneration && (
        nextDraft.text.trim() === state.draft?.text.trim() ||
        nextDraft.text.trim() === state.editableText.trim()
      )) {
        dispatch({ type: "GENERATE_ERROR", message: UNCHANGED_DRAFT });
        return;
      }
      dispatch({ type: "GENERATE_SUCCESS", draft: nextDraft });
      if (!isRegeneration) noteTaskScreen(card.cardId, "draft", false, taskSource);
      if (isRegeneration) setGenerationRound(variation);
    } catch {
      if (requestController.current !== controller) return;
      dispatch({
        type: "GENERATE_ERROR",
        message: isRegeneration ? REWRITE_UNAVAILABLE : GENERATION_UNAVAILABLE,
      });
    } finally {
      window.clearTimeout(timeout);
      if (requestController.current === controller) {
        requestController.current = null;
      }
    }
  }

  /** 首次点击生成按钮。 */
  async function handleGenerate(): Promise<void> {
    await generateDraft(false);
  }

  /** 替换手动修改过的文字前，让顾客选择保留或重写。 */
  async function handleRegenerate(): Promise<void> {
    if (!replaceEditedVersion && state.draft && state.editableText !== state.draft.text) {
      setReplaceEditedVersion(true);
      return;
    }
    setReplaceEditedVersion(false);
    await generateDraft(true);
  }

  /** 编辑草稿文本并退出替换提示。 */
  function handleDraftTextChange(
    event: ChangeEvent<HTMLTextAreaElement>,
  ): void {
    setReplaceEditedVersion(false);
    dispatch({ type: "EDIT_TEXT", text: event.target.value });
  }

  /** 顾客主动确认后保存最终文字，成功时展示送达页。 */
  async function handleConfirm(): Promise<void> {
    if (!state.draft || state.rating === null || state.busy || !state.editableText.trim() || inFlightSave.current) return;
    inFlightSave.current = true;
    setSaving(true);
    setSaveError("");
    setReplaceEditedVersion(false);
    try {
      await sendVisit(card.cardId, {
        score: state.rating,
        itemId: state.itemId,
        tagIds: state.selectedTagIds,
        text: state.editableText.trim(),
      }, reviewSelectionKey(shop, state.itemId, state.selectedTagIds));
      dispatch({ type: "CONFIRM" });
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "保存失败，请重试。");
    } finally {
      inFlightSave.current = false;
      setSaving(false);
    }
  }

  /** 编辑低分内部反馈文本。 */
  function handlePrivateTextChange(
    event: ChangeEvent<HTMLTextAreaElement>,
  ): void {
    setPrivateText(event.target.value.slice(0, 2_000));
  }

  /** 提交低分内部反馈，不调用 LLM。 */
  async function handlePrivateSubmit(): Promise<void> {
    if (
      state.rating === null ||
      privateText.trim().length < 3 ||
      state.busy
    ) {
      return;
    }
    dispatch({ type: "PRIVATE_SUBMIT_START" });
    try {
      await sendVisit(card.cardId, {
        itemId: null, tagIds: [],
        score: state.rating,
        text: privateText.trim(),
      });
      dispatch({ type: "PRIVATE_SUBMIT_SUCCESS" });
    } catch {
      dispatch({
        type: "PRIVATE_SUBMIT_ERROR",
        message: "反馈暂时没有保存成功，请稍后再试。",
      });
    }
  }

  /** 回到第一步重新选择评分。 */
  function handleBackToRating(): void {
    dispatch({ type: "BACK_TO_RATING" });
    noteTaskScreen(card.cardId, "rating", false, taskSource);
    setPrivateText("");
    setGenerationRound(1);
  }

  /** 重置整条 A1 流程并生成新的匿名触碰事件。 */
  function handleReset(): void {
    dispatch({ type: "RESET" });
    setReplaceEditedVersion(false);
    setPrivateText("");
    setGenerationRound(1);
    setSaveError("");
    restartVisit(card.cardId);
    void recordTapOnce(card.cardId).catch(() => {});
  }

  const errorPanelView = feedbackError ? (
    <div ref={errorPanel} role="alert"
      className="scroll-mt-20 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm leading-6 text-red-900">
      {feedbackError}
    </div>
  ) : null;
  return (
    <div className="mx-auto flex w-full max-w-lg flex-col gap-4">
      <FlowHeader card={card} merchant={merchant} screen={state.screen} homeHref={homeHref} customer={customer} />
      {state.notice ? (
        <div
          role="status"
          className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm leading-6 text-amber-900"
        >
          {state.notice}
        </div>
      ) : null}

      {state.screen === A1_SCREEN.RATING ? (
        <>
          <section className="surface-card fade-up p-4 sm:p-8">
            <Heading className={STEP_HEADING}>
              这次到店感受怎么样？
            </Heading>
            <p className="mt-3 text-sm leading-6 text-stone-600">
              评分和反馈仅商家可见。
            </p>
            <div className="mt-6 flex justify-between gap-1">
              {[1, 2, 3, 4, 5].map(
                /** 渲染一个可选择的星级按钮。 */
                (value) => (
                  <RatingChoice
                    key={value}
                    value={value}
                    selectedRating={state.rating}
                    disabled={state.busy}
                    onSelect={handleSelectRating}
                  />
                ),
              )}
            </div>
            <div className="mt-3 flex justify-between text-xs text-stone-600">
              <span>需要改进</span>
              <span>非常满意</span>
            </div>
          </section>
          <ShopPhotoGallery shopId={merchant.id} photos={shop.photos} itemId={null} />
        </>
      ) : null}

      {state.screen === A1_SCREEN.DETAILS ? (
        <fieldset disabled={state.busy} className="min-w-0 space-y-4 fade-up" aria-label="选择评价项目与评价项">
          {items.length > 0 && <div className="surface-card p-4 sm:p-8">
            <p className="eyebrow">补充反馈</p>
            <Heading className={`mt-2 ${STEP_HEADING}`}>
              你想评价哪一项？
            </Heading>
            <p className="mt-3 text-sm leading-6 text-stone-600">
              {itemRequired ? "请先选择一个项目，再勾选符合实际的描述。" : "可以选一个评价项目，再勾选符合实际的描述。"}
            </p>
            <div className="mt-6 grid gap-3">
              {items.map(
                /** 渲染一个可供顾客确认的评价项目。 */
                (item) => (
                  <div key={item.id} className="space-y-1">
                  <ItemChoice
                    item={item}
                    selected={state.itemId === item.id}
                    onSelect={handleSelectItem}
                  />
                  <ShopPhotoGallery shopId={merchant.id} photos={shop.photos} itemId={item.id} mainPhotoId={item.mainPhotoId} />
                  </div>
                ),
              )}
            </div>
          </div>}

          {availableTags.length === 0 ? <>
            {items.length === 0 && <p role="status" className="surface-card p-6">当前门店暂无可选的评价标签。</p>}
            <button type="button" className="secondary-button w-full" onClick={handleBackToRating}>返回修改评分</button>
          </> : <div className="surface-card p-4 sm:p-8">
            <div className="flex items-end justify-between gap-4">
              <div>
                <p className="font-black text-stone-950">哪些情况符合这次到店感受？</p>
                <p className="mt-1 text-xs leading-5 text-stone-500">
                  至少 1 个，最多 3 个
                </p>
              </div>
              <span className="rounded-full bg-stone-100 px-3 py-1 text-xs font-bold text-stone-600">
                {state.selectedTagIds.length}/3
              </span>
            </div>
            <div className="mt-5 flex flex-wrap gap-2">
              {availableTags.map(
                /** 渲染一个当前场景可选的体验标签。 */
                (option) => (
                  <TagChoice
                    key={option.tagId}
                    tagId={option.tagId}
                    label={option.label}
                    selected={state.selectedTagIds.includes(option.tagId)}
                    onToggle={handleToggleTag}
                  />
                ),
              )}
            </div>
            <div className="mt-6 border-t border-stone-900/10 pt-5">
              <div className="flex items-baseline justify-between gap-3">
                <label htmlFor="a1-customer-note" className="text-sm font-bold text-stone-800">
                  补充一句<span className="ml-1 font-normal text-stone-500">（选填）</span>
                </label>
                <span className="text-xs tabular-nums text-stone-500">
                  {countGraphemes(state.customerNote)}/{NOTE_MAX_LENGTH}
                </span>
              </div>
              <textarea
                id="a1-customer-note"
                className="field mt-2 leading-6"
                rows={3}
                value={state.customerNote}
                onChange={(event) => dispatch({ type: "EDIT_NOTE", text: event.target.value })}
                placeholder={customerNotePrompt(selectedItem, lastTagLabel)}
              />
            </div>
            <div className="mt-7 grid gap-2">
              {errorPanelView}
              <button
                type="button"
                className="primary-button w-full"
                onClick={handleGenerate}
                disabled={
                  state.busy ||
                  state.selectedTagIds.length === 0 ||
                  (state.itemId !== null && !selectedItem)
                }
              >
                {state.busy ? (
                  <LoaderCircle
                    aria-hidden="true"
                    className="size-4 animate-spin"
                  />
                ) : (
                  <Sparkles aria-hidden="true" className="size-4" />
                )}
                {state.busy ? "正在整理反馈…" : state.error ? "重新生成" : "AI 整理反馈"}
              </button>
              <button
                type="button"
                className="secondary-button w-full"
                onClick={handleBackToRating}
                disabled={state.busy}
              >
                返回修改评分
              </button>
            </div>
          </div>}
        </fieldset>
      ) : null}

      {state.screen === A1_SCREEN.DRAFT && state.draft ? (
        <fieldset disabled={saving} className="min-w-0 space-y-4 fade-up">
          <div className="surface-card p-4 sm:p-8">
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="eyebrow">AI 整理 · 仅商家可见</p>
                <Heading className={`mt-2 ${STEP_HEADING}`}>
                  确认给商家的反馈
                </Heading>
              </div>
              <span className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-blue-50 text-blue-600">
                <ClipboardCheck aria-hidden="true" className="size-5" />
              </span>
            </div>
            <p className="mt-3 text-sm leading-6 text-stone-600">
              请核对内容，发送前可以直接修改。
            </p>
            <div className="mt-5 rounded-2xl border border-blue-500/10 bg-blue-50/70 p-4">
              <p className="text-xs font-bold text-blue-700">你的选择</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {selectedItem ? (
                  <span className="rounded-full bg-white/80 px-3 py-1 text-xs font-bold text-stone-700">
                    {selectedItem.name}
                  </span>
                ) : null}
                {state.selectedTagIds.map(
                  /** 展示本次请求中顾客选定的标签。 */
                  (tagId) => {
                    const label =
                      availableTags.find(
                        /** 在已审核场景标签中定位标准维度。 */
                        (option) => option.tagId === tagId,
                      )?.label ?? tagId;
                    return (
                      <span
                        key={tagId}
                        className="rounded-full border border-blue-500/10 bg-white/80 px-3 py-1 text-xs font-bold text-blue-700"
                      >
                        {label}
                      </span>
                    );
                  },
                )}
                {customerNote ? (
                  <span className="rounded-full bg-white/80 px-3 py-1 text-xs font-bold text-stone-700">
                    你的补充
                  </span>
                ) : null}
              </div>
            </div>
            <label className="mt-5 block">
              <span className="text-sm font-bold text-stone-800">反馈内容</span>
              <textarea
                value={state.editableText}
                onChange={handleDraftTextChange}
                rows={6}
                readOnly={state.busy}
                className="field mt-2 leading-7 read-only:bg-stone-100/70"
                aria-label="可编辑反馈草稿"
              />
              <span className="mt-1 block text-right text-xs text-stone-400">
                {countGraphemes(state.editableText)}/{DRAFT_MAX_LENGTH}
              </span>
            </label>
            <div className="mt-5 grid gap-2">
              {errorPanelView}
              <button
                type="button"
                className="primary-button w-full"
                onClick={handleConfirm}
                disabled={state.busy || !state.editableText.trim()}
              >
                {saving ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin" /> : <Check aria-hidden="true" className="size-4" />}
                {saving ? "正在发送…" : "确认发送给商家"}
              </button>
              {replaceEditedVersion ? (
                <p role="status" className="text-sm text-stone-600">换一版会替换你刚改的文字。</p>
              ) : null}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={handleRegenerate}
                  disabled={
                    state.busy || generationRound >= 3
                  }
                >
                  <RefreshCw aria-hidden="true" className="size-4" />
                  {state.busy ? "正在重写…" : replaceEditedVersion ? "生成并替换" : "换一版"}
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={replaceEditedVersion ? () => setReplaceEditedVersion(false) : handleReset}
                  disabled={state.busy}
                >
                  {replaceEditedVersion ? "保留我的修改" : "重新开始"}
                </button>
              </div>
            </div>
          </div>
        </fieldset>
      ) : null}

      {state.screen === A1_SCREEN.PRIVATE_FEEDBACK ? (
        <section className="surface-card fade-up p-4 sm:p-8">
          <p className="eyebrow flex items-center gap-2">
            <ShieldCheck aria-hidden="true" className="size-5 text-blue-600" />
            仅商家可见
          </p>
          <Heading className={`mt-2 ${STEP_HEADING}`}>
            告诉我们哪里需要改进
          </Heading>
          <p className="mt-3 text-sm leading-6 text-stone-600">
            你选择了 {state.rating} 星，反馈至少写 3 个字。
          </p>
          <label className="mt-6 block">
            <span className="text-sm font-bold text-stone-800">具体反馈</span>
            <textarea
              value={privateText}
              readOnly={state.busy}
              onChange={handlePrivateTextChange}
              rows={6}
              className="field mt-2 leading-7"
              placeholder="例如：结账时排队较久，希望能增加收银人员。"
            />
            <span className="mt-1 block text-right text-xs text-stone-400">
              {privateText.length}/2000
            </span>
          </label>
          {errorPanelView}
          <button
            type="button"
            className="primary-button mt-5 w-full"
            onClick={handlePrivateSubmit}
            disabled={state.busy || privateText.trim().length < 3}
          >
            {state.busy ? "正在保存…" : "发送给商家"}
          </button>
          <button
            type="button"
            className="secondary-button mt-2 w-full"
            onClick={handleBackToRating}
            disabled={state.busy}
          >
            返回修改评分
          </button>
        </section>
      ) : null}

      {state.screen === A1_SCREEN.SUBMITTED ? (
        <section className="surface-card fade-up p-7 text-center sm:p-10">
          <div className="mx-auto flex size-16 items-center justify-center rounded-full bg-emerald-100 text-emerald-900">
            <Check aria-hidden="true" className="size-8" />
          </div>
          <Heading className="mt-5 text-3xl font-black tracking-tight text-stone-950">
            反馈已送达
          </Heading>
          <p className="mx-auto mt-3 max-w-sm text-sm leading-6 text-stone-600">
            感谢你的反馈，内容仅商家可见。
          </p>
          {state.draft && (
            <details className="mt-5 rounded-2xl bg-slate-50 p-4 text-left text-sm text-slate-700">
              <summary className="cursor-pointer font-semibold">查看反馈内容</summary>
              <p className="mt-2 leading-6 whitespace-pre-wrap [overflow-wrap:anywhere]">{state.editableText}</p>
            </details>
          )}
          <div className="mt-7 grid gap-2">
            <button
              type="button"
              className="primary-button"
              onClick={handleReset}
            >
              再写一条
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
