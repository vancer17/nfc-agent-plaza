/**
 * A1 顾客体验辅助主流程。
 *
 * 所有评分共用图片、标签、原话与可编辑的 AI 评价草稿。
 * 顾客可自行核对、复制并打开平台，只有单独确认发送才向门店提交。
 */
"use client";

import {
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  Info,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  Star,
  X,
} from "lucide-react";
import Link from "next/link";
import {
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
} from "react";
import { retainedShopTags, reviewSelectionKey, shopTagOptions, type ShopConfig } from "@/domain/shops";
import { catalogItemTypeLabel } from "@/domain/catalog-items";
import { ExperienceTags } from "./experience-tags";
import { ExperienceVision } from "@/components/vision/experience-vision";
import { requestReviewDraft, ReviewGenerationError } from "@/lib/review-generation";
import { ReviewLaunchButton, ReviewLaunchGroup } from "@/components/a1/review-launch-button";
import { ShopPhotoGallery } from "@/components/shops/store-gallery";
import { useStorefrontDialog } from "@/components/shops/storefront-dialog";
import { noteReviewLaunch, noteTaskScreen, recordTapOnce, restartVisit, sendVisit, startRating } from "@/lib/store-visit";
import { countGraphemes, DRAFT_MAX_LENGTH } from "@/domain/a1/draft-text";
import {
  A1_SCREEN,
  canReopenDraft,
  createInitialA1FlowState,
  reduceA1Flow,
} from "@/domain/a1/flow-state";
import {
  type CatalogItem,
  type Merchant,
  type NfcCard,
  type ReviewDraftRequest,
  type ReviewTarget,
} from "@/domain/a1/schema";
import { createAnonymousId } from "@/lib/anonymous-id";
import { copyText } from "@/lib/clipboard";
import { REVIEW_FALLBACK_HASH, reviewLaunchLabel } from "@/lib/review-target";
import styles from "./experience-flow.module.css";

/** 面向顾客的可重试生成状态。 */
const GENERATION_UNAVAILABLE = "这次没能生成评价，你填写的内容还在。";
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

/** 顾客主动复制原话或核对过的当前稿，链接和统计接口均不携带文字。 */
interface PlatformEntryProps {
  cardId: string;
  targets: ReviewTarget[];
  text?: string;
  reviewed?: boolean;
  disabled?: boolean;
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
  const selected = selectedRating !== null && value <= selectedRating;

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
      aria-pressed={value === selectedRating}
      className={`flex min-h-12 flex-1 items-center justify-center rounded-xl transition ${
        selected
          ? "text-amber-500"
          : "text-slate-300 hover:text-amber-500"
      } disabled:opacity-50`}
    >
      <Star
        aria-hidden="true"
        className={`size-9 ${selected ? "fill-current" : ""}`}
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
      className={`min-w-0 flex-1 rounded-xl border px-3 py-2.5 text-left transition [overflow-wrap:anywhere] sm:py-3 ${
        selected
          ? "border-blue-500/40 bg-blue-50 ring-2 ring-blue-500/10"
          : "border-stone-900/10 bg-white/65 hover:border-blue-400/40"
      }`}
    >
      <span className="flex items-center justify-between gap-2">
        <span className="min-w-0">
          <span className="block text-sm font-bold text-stone-950">{item.name}</span>
          {item.description && <span className="mt-1 line-clamp-1 text-xs leading-5 text-stone-500 sm:line-clamp-2">{item.description}</span>}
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

/** 按实际跳转目的地命名按钮，只记录顾客主动尝试打开的平台。 */
function PlatformButton({ cardId, target, text, reviewed, disabled, primary }: Omit<PlatformEntryProps, "targets"> & {
  target: ReviewTarget;
  primary?: boolean;
}): ReactElement {
  /** 打开平台不触发评分或提交反馈。 */
  function handleLaunch(): void {
    noteReviewLaunch(cardId, target.platform);
  }

  return (
    <ReviewLaunchButton
      target={target}
      label={(reviewed ? "复制并" : text ? "复制原文并" : "") + reviewLaunchLabel(target)}
      draft={text}
      disabled={disabled}
      className={primary ? "primary-button w-full text-balance max-[360px]:px-2 max-[360px]:text-sm [overflow-wrap:anywhere]" :
        "secondary-button w-full justify-between gap-3 text-left text-sm text-blue-700 [overflow-wrap:anywhere]"}
      onLaunch={handleLaunch}
    />
  );
}

/** 复用门店原生弹窗的焦点约束、返回手势以及关闭后的焦点归还。 */
function PlatformSheet({ cardId, targets, text, reviewed, onDismiss }: PlatformSheetProps): ReactElement {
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
              (target: ReviewTarget): ReactElement => <PlatformButton key={target.id} cardId={cardId} target={target} text={text} reviewed={reviewed} />,
            )}
          </ReviewLaunchGroup>
        </div>
      </div>
    </dialog>
  );
}

/** 核对页直接列出本店的平台。顾客选定后才复制与唤起。 */
function PlatformEntry({ cardId, targets, text, reviewed, disabled }: PlatformEntryProps): ReactElement | null {
  const [open, setOpen] = useState(false);
  if (!targets.length) return null;

  function showPlatforms(event: MouseEvent<HTMLButtonElement>): void {
    event.currentTarget.focus({ preventScroll: true });
    setOpen(true);
  }

  return (
    <section aria-label="平台评价" className="grid min-w-0 gap-2">
      {reviewed || targets.length === 1 ? <ReviewLaunchGroup>
        {targets.map((target) => (
          <PlatformButton key={target.id} cardId={cardId} target={target} text={text}
            reviewed={reviewed} disabled={disabled} primary={reviewed && targets.length === 1} />
        ))}
      </ReviewLaunchGroup> : (
        <button type="button" aria-haspopup="dialog" onClick={showPlatforms} disabled={disabled}
          className="inline-flex min-h-11 items-center justify-center gap-1 text-sm font-semibold text-blue-700">
          {text ? "复制原文并前往评价平台" : "直接去平台"} <ChevronRight aria-hidden="true" className="size-4" />
        </button>
      )}
      {open && targets.length > 1 && !reviewed &&
        <PlatformSheet cardId={cardId} targets={targets} text={text} onDismiss={() => setOpen(false)} />}
    </section>
  );
}

/** 聚合页和顾客主页已自带门店导航，不再显示重复标题。 */
function FlowHeader({ card, merchant, homeHref, customer }: FlowHeaderProps) {
  if (customer) return null;
  return (
    <div className="flex items-center justify-between gap-3 px-1">
      <Link href={homeHref ?? ("/t/" + card.cardId)}
        className="inline-flex shrink-0 items-center gap-2 text-sm font-bold text-stone-600">
        <ArrowLeft aria-hidden="true" className="size-4" />
        {homeHref ? "返回本店" : "返回卡片"}
      </Link>
      <div className="min-w-0 text-right">
        <p className="truncate text-sm font-black text-stone-950">{merchant.name}</p>
        {card.pointType !== "online" && <p className="mt-0.5 truncate text-xs text-stone-500">{card.pointLabel}</p>}
      </div>
    </div>
  );
}

/** 选项是可修改的素材。点选只切换勾选状态，顾客主动确认后才合成。 */
function ExperienceDetails({ options, selected, onToggle }: {
  options: string[];
  selected: string[];
  onToggle: (value: string) => void;
}) {
  const choices = useRef<HTMLElement>(null);
  useEffect(() => {
    choices.current?.scrollIntoView?.({ block: "nearest" });
  }, [options]);
  return <section ref={choices} className="grid min-w-0 scroll-mt-20 scroll-mb-24 gap-2" aria-label="补充真实感受">
    <div className="flex flex-wrap items-center justify-between gap-1">
      <p className="text-sm font-bold">哪些符合你的感受？</p>
      <span className="text-xs text-slate-500">可多选</span>
    </div>
    <div className="flex min-w-0 flex-wrap gap-2">
      {options.map(value => {
        const active = selected.includes(value);
        return <button type="button" key={value} aria-pressed={active} onClick={() => onToggle(value)}
          className={`flex min-h-11 min-w-[calc(50%_-_0.25rem)] max-w-full flex-auto scroll-mt-20 scroll-mb-24 items-start gap-1.5 rounded-xl border px-2 py-2.5 text-left transition-colors ${
            active ? "border-blue-500 bg-blue-50 text-blue-700" :
              "border-slate-200 bg-white text-slate-700 hover:border-blue-300"
          }`}>
          <span aria-hidden="true" className={`mt-0.5 grid size-4 shrink-0 place-items-center rounded-[.3rem] border ${
            active ? "border-blue-600 bg-blue-600 text-white" : "border-slate-300"
          }`}>{active && <Check size={13} strokeWidth={3} />}</span>
          <span className="min-w-0 text-sm leading-5 font-medium [overflow-wrap:anywhere]">{value}</span>
        </button>;
      })}
    </div>
  </section>;
}

/** 随顾客刚选的体验或项目提示一件可回忆的小事。 */
function customerNotePrompt(
  item: CatalogItem | null,
  tagLabel?: string,
): string {
  if (tagLabel && countGraphemes(tagLabel) <= 12) return `关于「${tagLabel}」，你有什么感受？`;
  if (item && countGraphemes(item.name) <= 12) return `关于${catalogItemTypeLabel(item)}「${item.name}」，你最记得哪个细节？`;
  return "这次到店如何？也可只加照片";
}

/** A1 顾客端完整体验流程。 */
export function ExperienceFlow({ card, shop, homeHref, customer = false, taskSource }: ExperienceFlowProps) {
  const Heading = customer ? "h2" : "h1";
  const privacyId = useId();
  const [showPrivacy, setShowPrivacy] = useState(false);
  const { merchant } = shop;
  const noteField = useRef<HTMLTextAreaElement>(null);
  const draftField = useRef<HTMLTextAreaElement>(null);
  const [photo, setPhoto] = useState<File>();
  const [copyResult, setCopyResult] = useState<{ text: string; success: boolean }>();
  const [showAllItems, setShowAllItems] = useState(false);
  const { items } = shop;
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const inFlightSave = useRef(false);
  const [state, dispatch] = useReducer(
    reduceA1Flow,
    createInitialA1FlowState(),
  );
  const [generationRound, setGenerationRound] = useState(1);
  const [replaceEditedVersion, setReplaceEditedVersion] = useState(false);
  const requestController = useRef<AbortController | null>(null);
  const errorPanel = useRef<HTMLDivElement>(null);
  const feedbackError = saveError || (!saving && state.error);
  const showingDraft = state.screen === A1_SCREEN.DRAFT || Boolean(state.preview);
  useEffect(/** 长项目列表和手机小屏下，整理或保存失败的提示应在可见区域内。 */ (): void => {
    if (feedbackError) errorPanel.current?.scrollIntoView?.({ block: "nearest" });
  }, [feedbackError]);
  useEffect(/** 长表单提交后从编辑器顶部开始核对，不拉起手机键盘。 */ () => {
    if (showingDraft) draftField.current?.closest("fieldset")?.scrollIntoView?.({ block: "nearest" });
  }, [showingDraft]);
  const selectedItem =
    items.find(
      /** 读取顾客当前选择的具体评价项目。 */
      (item) => item.id === state.itemId,
    ) ?? null;
  const availableTags = useMemo(() => shopTagOptions(shop, state.itemId), [shop, state.itemId]);
  const lastTagId = state.selectedTagIds.at(-1);
  const lastTagLabel = availableTags.find((option) => option.tagId === lastTagId)?.label;
  const customerNote = state.customerNote.trim();
  const detailCount = state.selectedDetails.length;
  const reopen = canReopenDraft(state);
  // 纯增选沿用当前稿。取消或替换了某项时重新从素材起草，避免把旧感受带回。
  const merging = Boolean(state.draft && detailCount > state.appliedDetails.length &&
    state.appliedDetails.every(value => state.selectedDetails.includes(value)));
  const hasMaterial = Boolean(photo || selectedItem || customerNote || state.selectedTagIds.length || detailCount);
  const needsChoice = state.suggestionSet && !detailCount && !customerNote && !reopen && !photo;
  const visibleItems = showAllItems || items.length <= 3 ? items : items.slice(0, 3);
  // 项目折叠后，保留已选项目供顾客取消。
  const extraItem = selectedItem && !visibleItems.includes(selectedItem) ? selectedItem : null;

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

  /** 记录评分步骤，原文和评分只在主动发送后进入门店记录。 */
  function handleSelectRating(rating: number): void {
    if (state.rating === rating) return;
    dispatch({ type: "SELECT_RATING", rating });
    startRating(card.cardId);
    noteTaskScreen(card.cardId, "details", true, taskSource);
    setSaveError("");
  }

  /** 全店标签可跨项目保留，原项目下的专属标签随选择失效。 */
  function handleSelectItem(id: string): void {
    const itemId = id === state.itemId ? null : id;
    setSaveError("");
    dispatch({ type: "SELECT_ITEM", itemId, retainedTagIds: retainedShopTags(shop, availableTags, state.selectedTagIds, itemId) });
  }

  /** 换图或移除时作废旧照片以及与其相关的建议。 */
  function changePhoto(file?: File): void {
    cancelGeneration();
    setPhoto(file);
    setSaveError("");
    dispatch({ type: "CHANGE_PHOTO" });
  }

  function cancelGeneration(): void {
    requestController.current?.abort();
    requestController.current = null;
    dispatch({ type: "CANCEL_GENERATION" });
  }

  function handleToggleTag(tagId: string): void {
    setSaveError("");
    dispatch({ type: "TOGGLE_TAG", tagId });
  }

  /** 同一请求同时携带本次照片及文字素材。取消、卸载后忽略所有迟到的片段及结果。 */
  async function generateDraft(isRegeneration: boolean): Promise<void> {
    if (!state.rating || !hasMaterial || inFlightSave.current || state.busy || requestController.current) return;
    if (isRegeneration && (generationRound >= 3 || !state.editableText.trim())) return;
    const variation = isRegeneration ? generationRound + 1 : 1;
    const controller = new AbortController();
    requestController.current = controller;
    setSaveError("");
    setCopyResult(undefined);
    dispatch({ type: "GENERATE_START" });
    // 改过正文再换稿时只沿用当前稿的意思，避免把顾客删掉的感受重新写回。
    const previousDraft = isRegeneration || merging ? state.editableText.trim() : "";
    const additions = state.selectedDetails.filter(value => !previousDraft || !state.appliedDetails.includes(value));
    const requestBody: ReviewDraftRequest = {
      type: "review_draft",
      requestId: createAnonymousId(),
      payload: {
        cardId: card.cardId,
        selectionKey: reviewSelectionKey(shop, state.itemId, state.selectedTagIds),
        score: state.rating,
        itemId: state.itemId,
        tagIds: state.selectedTagIds,
        ...(customerNote ? { customerNote } : {}),
        ...(additions.length ? { experienceDetails: additions } : {}),
        ...(previousDraft ? { previousDraft } : {}),
        variation,
      },
    };

    try {
      const result = await requestReviewDraft(requestBody, {
        photo, signal: controller.signal,
        onPreview: text => {
          if (requestController.current === controller) dispatch({ type: "PREVIEW_DRAFT", text });
        },
      });
      if (requestController.current !== controller) return;
      if (result.kind === "review_suggestions") {
        dispatch(isRegeneration || additions.length
          ? { type: "GENERATE_ERROR", message: isRegeneration ? REWRITE_UNAVAILABLE : GENERATION_UNAVAILABLE }
          : { type: "SUGGEST_EXPERIENCE", suggestionSet: result });
        return;
      }
      if (isRegeneration && (result.text.trim() === state.draft?.text.trim() ||
        result.text.trim() === state.editableText.trim())) {
        dispatch({ type: "GENERATE_ERROR", message: UNCHANGED_DRAFT });
        return;
      }
      dispatch({ type: "GENERATE_SUCCESS", draft: result });
      if (state.screen !== A1_SCREEN.DRAFT) noteTaskScreen(card.cardId, "draft", false, taskSource);
      setGenerationRound(variation);
    } catch (error) {
      if (requestController.current !== controller) return;
      let message = isRegeneration ? REWRITE_UNAVAILABLE : GENERATION_UNAVAILABLE;
      if (error instanceof ReviewGenerationError) {
        if (error.code === "unchanged_draft") message = UNCHANGED_DRAFT;
        else if (error.code === "model_timeout") message = isRegeneration
          ? "换稿超时，已保留当前文字。" : "生成超时，你填写的内容还在。";
        else if ((error.status >= 400 && error.status < 500) || error.code === "model_not_configured") {
          message = error.message;
        }
      }
      dispatch({ type: "GENERATE_ERROR", message });
    } finally {
      if (requestController.current === controller) requestController.current = null;
    }
  }

  /** 回到原话后可继续核对已经编辑的整理稿，原始材料发生变化才重新生成。 */
  function handleGenerate(): void {
    setSaveError("");
    setCopyResult(undefined);
    if (reopen) {
      dispatch({ type: "OPEN_DRAFT" });
      noteTaskScreen(card.cardId, "draft", false, taskSource);
    } else {
      void generateDraft(false);
    }
  }

  /** 保留原文与编辑稿，返回上一步不会复制整理稿或提交反馈。 */
  function handleBackToDetails(): void {
    setCopyResult(undefined);
    setSaveError("");
    setReplaceEditedVersion(false);
    dispatch({ type: "BACK_TO_DETAILS" });
    noteTaskScreen(card.cardId, "details", false, taskSource);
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

  function toggleDetail(value: string): void {
    setSaveError("");
    setReplaceEditedVersion(false);
    dispatch({ type: "TOGGLE_DETAIL", value });
  }

  /** 编辑草稿文本并退出替换提示。 */
  function editText(text: string): void {
    setReplaceEditedVersion(false);
    setCopyResult(undefined);
    setSaveError("");
    dispatch({ type: "EDIT_TEXT", text });
  }

  /** 单独复制不打开平台、不上报点击；失败时选中对应的当前文本。 */
  async function copyCurrent(): Promise<void> {
    const ref = state.screen === A1_SCREEN.DRAFT ? draftField : noteField;
    const field = ref.current;
    if (!field || !field.value.trim()) return;
    const text = field.value;
    const success = await copyText(text);
    if (ref.current !== field || field.value !== text) return;
    if (!success) {
      field.focus();
      field.select();
    }
    setCopyResult({ text, success });
  }

  /** 顾客主动确认后保存最终文字，成功时展示送达页。 */
  async function handleConfirm(): Promise<void> {
    const assisted = state.screen === A1_SCREEN.DRAFT;
    const text = assisted ? state.editableText.trim() : customerNote;
    if (!text || state.rating === null || state.busy || inFlightSave.current) return;
    inFlightSave.current = true;
    setSaving(true);
    setSaveError("");
    setReplaceEditedVersion(false);
    try {
      await sendVisit(card.cardId, {
        score: state.rating,
        itemId: state.itemId,
        tagIds: state.selectedTagIds,
        text,
        contentKind: assisted ? "assisted" : "original",
      }, reviewSelectionKey(shop, state.itemId, state.selectedTagIds));
      setPhoto(undefined);
      dispatch({ type: "CONFIRM" });
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "保存失败，请重试。");
    } finally {
      inFlightSave.current = false;
      setSaving(false);
    }
  }

  /** 重置整条 A1 流程并生成新的匿名触碰事件。 */
  function handleReset(): void {
    setCopyResult(undefined);
    changePhoto();
    dispatch({ type: "RESET" });
    setReplaceEditedVersion(false);
    setShowAllItems(false);
    setShowPrivacy(false);
    setGenerationRound(1);
    setSaveError("");
    restartVisit(card.cardId);
    void recordTapOnce(card.cardId).catch(() => {});
  }

  const choices = !state.busy && state.suggestionSet && (
    <ExperienceDetails options={state.suggestionSet.suggestions} selected={state.selectedDetails} onToggle={toggleDetail} />
  );
  const generateLabel = reopen ? "查看评价草稿" : detailCount ? `生成评价（${detailCount}）` :
    state.suggestionSet ? "生成评价" : state.error ? "重新生成" : "AI 帮我写评价";
  const cancelButton = state.busy && (
    <button type="button" className="secondary-button shrink-0 px-3 text-sm" onClick={cancelGeneration}>取消生成</button>
  );
  const errorPanelView = feedbackError ? (
    <div ref={errorPanel} role="alert"
      className="scroll-mt-20 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm leading-6 text-red-900">
      {feedbackError}
    </div>
  ) : null;
  return (
    <div className="mx-auto flex w-full max-w-lg flex-col gap-4">
      <FlowHeader card={card} merchant={merchant} homeHref={homeHref} customer={customer} />
      {!showingDraft && state.screen !== A1_SCREEN.SUBMITTED && (
        <div className="surface-card fade-up min-w-0 p-4 sm:p-7">
          <fieldset disabled={state.busy || saving} className="min-w-0" aria-label="填写到店体验">
            <Heading className={STEP_HEADING}>这次体验怎么样？</Heading>
            <div className="mt-3 flex items-center gap-1" role="group" aria-label="到店评分">
              {[1, 2, 3, 4, 5].map(value =>
                <RatingChoice key={value} value={value} selectedRating={state.rating}
                  disabled={state.busy} onSelect={handleSelectRating} />)}
            </div>
            <div className="flex justify-between px-2 text-xs text-slate-500">
              <span>需要改进</span><span>非常满意</span>
            </div>

            {items.length > 0 && <div className="mt-4 sm:mt-5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-bold">评价项目<span className="font-normal text-slate-500">（选填）</span></p>
                {items.length > 3 && <button type="button" className="min-h-10 text-sm font-semibold text-blue-700"
                  aria-expanded={showAllItems} onClick={() => setShowAllItems(!showAllItems)}>
                  {showAllItems ? "收起项目" : "全部 " + items.length + " 项"}
                </button>}
              </div>
              <div className="mt-2 grid gap-2">
                {(extraItem ? [...visibleItems, extraItem] : visibleItems).map(
                  /** 项目不依赖是否配置标签，仍可单独查看照片。 */
                  (item) => (
                    <div key={item.id} className="flex min-w-0 items-center gap-2">
                      <ItemChoice item={item} selected={state.itemId === item.id} onSelect={handleSelectItem} />
                      <ShopPhotoGallery shopId={merchant.id} photos={shop.photos} itemId={item.id} mainPhotoId={item.mainPhotoId} />
                    </div>
                  ),
                )}
              </div>
            </div>}

            {availableTags.length > 0 && <ExperienceTags key={state.itemId} options={availableTags}
              selected={state.selectedTagIds} notice={state.notice} onToggle={handleToggleTag} />}

            <div className="mt-4 min-w-0 sm:mt-5">
              <div className={styles.noteHeading}>
                <div className="text-sm">
                  <label htmlFor="a1-customer-note" className="font-bold">补充感受</label>
                  <span className="text-slate-500">（选填）</span>
                </div>
                {customerNote && <button type="button" onClick={copyCurrent}
                  className="inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-blue-700 disabled:opacity-50">
                  <Copy aria-hidden="true" className="size-4" />复制原文
                </button>}
                <button type="button" aria-label="图片用途" aria-expanded={showPrivacy} aria-controls={privacyId}
                  onClick={() => setShowPrivacy(!showPrivacy)} className={styles.privacy}>
                  <Info size={17} aria-hidden="true" />
                </button>
              </div>
              <p id={privacyId} hidden={!showPrivacy} className="pb-2 text-[.8125rem] leading-relaxed text-slate-600">
                生成评价时会将照片交给 AI 分析，不保存到门店相册。请避开人脸和个人信息。
              </p>
              <div className={styles.composer}>
                <textarea id="a1-customer-note" ref={noteField} rows={2}
                  className="scroll-mt-24 scroll-mb-40"
                  onFocus={event => event.currentTarget.scrollIntoView?.({ block: "nearest" })}
                  value={state.customerNote}
                  onChange={(event) => {
                    setCopyResult(undefined);
                    setSaveError("");
                    dispatch({ type: "EDIT_NOTE", text: event.target.value });
                  }}
                  placeholder={customerNotePrompt(selectedItem, lastTagLabel)}
                />
                <ExperienceVision file={photo} count={countGraphemes(state.customerNote)}
                  onChange={changePhoto} disabled={state.busy || saving} />
              </div>
              <div role="status" className={copyResult?.success ? "text-xs text-emerald-700" : "text-xs text-amber-800"}>
                {copyResult?.text === state.customerNote && (copyResult.success ? "原文已复制" : "已选中文字，请手动复制。")}
              </div>
            </div>
            {choices && <div className="mt-4 sm:mt-5">{choices}</div>}
          </fieldset>
          {errorPanelView}
          <div className={styles.generate}>
            <button type="button" onClick={handleGenerate} disabled={state.busy || saving || !state.rating || !hasMaterial || Boolean(needsChoice)}
              className="primary-button min-w-0 flex-1 gap-2 px-2 disabled:opacity-50" aria-live="polite">
              {state.busy ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin" /> :
                <Sparkles aria-hidden="true" className="size-4" />}
              {state.busy ? "正在生成评价…" : generateLabel}
            </button>
            {cancelButton}
          </div>
          <div className="grid gap-2">
            <PlatformEntry cardId={card.cardId} targets={merchant.reviewTargets}
              text={customerNote ? state.customerNote : undefined} disabled={state.busy || saving} />
            {customerNote && state.rating && <button type="button" onClick={handleConfirm} disabled={state.busy || saving}
              className="min-h-11 text-sm font-semibold text-blue-700">
              {saving ? "正在发送…" : "仅发送给商家"}
            </button>}
          </div>
        </div>
      )}

      {!showingDraft && state.screen !== A1_SCREEN.SUBMITTED &&
        <ShopPhotoGallery shopId={merchant.id} photos={shop.photos} itemId={null} />}

      {showingDraft ? (
        <fieldset disabled={saving} className="surface-card fade-up min-w-0 scroll-mt-20 space-y-4 p-4 sm:p-7">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Heading className={STEP_HEADING}>你的评价</Heading>
            <button type="button" onClick={handleBackToDetails} disabled={state.busy}
              className="inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-blue-700">
              <ArrowLeft aria-hidden="true" className="size-4" />修改素材
            </button>
          </div>
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <label htmlFor="a1-draft" className="text-sm font-bold text-stone-800">{state.busy ? "正在生成评价…" : "评价内容"}</label>
              <span className="inline-flex items-center gap-1 text-sm font-semibold text-amber-700">
                <Star aria-hidden="true" className="size-4 fill-current" />{state.rating} 星
              </span>
            </div>
            <textarea id="a1-draft" ref={draftField} value={state.preview || state.editableText} aria-label="可编辑评价草稿"
              onChange={event => editText(event.target.value)} rows={5} readOnly={state.busy}
              className="field leading-7 read-only:bg-stone-100/70" />
            <div className="mt-1 flex justify-between gap-2 text-xs text-stone-500">
              <span role="status" className={copyResult?.success ? "text-emerald-700" : "text-amber-800"}>
                {copyResult?.text === state.editableText && (copyResult.success ? "评价已复制" : "已选中文字，请手动复制。")}
              </span>
              <span>{countGraphemes(state.preview || state.editableText)}/{DRAFT_MAX_LENGTH}</span>
            </div>
          </div>
          {!state.appliedDetails.length && choices}
          {errorPanelView}
          {merging ? <div className="flex gap-2">
            <button type="button" className="primary-button min-w-0 flex-1 gap-2 px-2 text-sm" disabled={state.busy}
              onClick={handleGenerate} aria-live="polite">
              {state.busy ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin" /> :
                <Sparkles aria-hidden="true" className="size-4" />}
              {state.busy ? "正在生成评价…" : `融入评价（${detailCount}）`}
            </button>
            {state.busy ? cancelButton : <button type="button" className="secondary-button shrink-0 px-3 text-sm"
              onClick={() => dispatch({ type: "UNDO_DETAIL_CHANGES" })}>取消补充</button>}
          </div> : <div className="grid gap-2">
            <PlatformEntry cardId={card.cardId} targets={merchant.reviewTargets} reviewed
              text={state.editableText} disabled={state.busy || saving || !state.editableText.trim()} />
            {!merchant.reviewTargets.length && <button type="button" className="primary-button w-full"
              disabled={state.busy || !state.editableText.trim()} onClick={copyCurrent}>
              <Copy aria-hidden="true" className="size-4" />复制评价
            </button>}
            {replaceEditedVersion && <p role="status" className="text-sm text-stone-600">换一版会替换你刚改的文字。</p>}
            <div className="flex flex-wrap gap-2">
              <button type="button" className="secondary-button min-w-0 flex-1 px-2 text-sm"
                onClick={handleRegenerate} disabled={state.busy || generationRound >= 3 || !state.editableText.trim()}>
                <RefreshCw aria-hidden="true" className="size-4" />
                {state.busy ? "正在重写…" : replaceEditedVersion ? "生成并替换" : "换一版"}
              </button>
              {state.busy ? cancelButton : replaceEditedVersion ? <button type="button" className="secondary-button min-w-0 flex-1 px-2 text-sm"
                onClick={() => setReplaceEditedVersion(false)}>保留我的修改</button> :
                !!merchant.reviewTargets.length && <button type="button" className="secondary-button min-w-0 flex-1 px-2 text-sm"
                  disabled={state.busy || !state.editableText.trim()} onClick={copyCurrent}>
                  <Copy aria-hidden="true" className="size-4" />仅复制
                </button>}
            </div>
            <button type="button" className="min-h-11 text-sm font-semibold text-blue-700 disabled:opacity-50"
              onClick={handleConfirm} disabled={state.busy || !state.editableText.trim()}>
              {saving ? "正在发送…" : "仅发送给商家"}
            </button>
          </div>}
          <div className="flex items-start justify-between gap-3 border-t border-slate-100 pt-2">
            <details className="min-w-0 text-sm text-stone-600">
              <summary className="cursor-pointer py-3 font-semibold">查看素材</summary>
              <div className="grid gap-2 [overflow-wrap:anywhere]">
                {photo && <p>已选 1 张照片</p>}
                {selectedItem && <p>{selectedItem.name}</p>}
                {!!state.selectedTagIds.length && <p>{state.selectedTagIds.map(id =>
                  availableTags.find(option => option.tagId === id)?.label).filter(Boolean).join("、")}</p>}
                {state.appliedDetails.map(detail => <p key={detail}>{detail}</p>)}
                {customerNote && <p className="whitespace-pre-wrap">{state.customerNote}</p>}
              </div>
            </details>
            <button type="button" onClick={handleReset} disabled={state.busy}
              className="min-h-11 shrink-0 text-sm font-medium text-stone-600">重新开始</button>
          </div>
        </fieldset>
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
          {state.editableText && (
            <details className="mt-5 rounded-2xl bg-slate-50 p-4 text-left text-sm text-slate-700">
              <summary className="cursor-pointer font-semibold">查看反馈内容</summary>
              <p className="mt-2 leading-6 whitespace-pre-wrap [overflow-wrap:anywhere]">{state.editableText}</p>
            </details>
          )}
          <div className="mt-7 grid gap-2">
            <PlatformEntry cardId={card.cardId} targets={merchant.reviewTargets} />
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
