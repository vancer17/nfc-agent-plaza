// The native ProjectDoc is the editable timeline. This module maps A2's bounded
// mobile controls to OpenChatCut DraftEngine commands and native project fields.
export class EditError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.status = status;
  }
}
const sizes = {
  small: 84,
  medium: 108,
  large: 148
};
const colors = {
  white: '#ffffff',
  yellow: '#ffe052',
  black: '#151515'
};
const positions = {
  top: -32,
  center: 0,
  bottom: 32
};
const choice = (values, value, fallback) => Object.keys(values).find(key => values[key] === value) ?? fallback;
const clipsOf = timeline => timeline.items.filter(item => ['image', 'video'].includes(item.kind)).sort((a, b) => a.startFrame - b.startFrame);
const framesOf = timeline => clipsOf(timeline).reduce((sum, item) => sum + item.durationInFrames, 0);
const assetOf = (doc, id) => doc.assets.find(a => a.id === id);
const getTimeline = (doc, id) => doc.timelines.find(t => t.id === id);
const captionData = item => ({
  id: item.id,
  text: item.props?.text ?? '',
  startFrame: item.startFrame,
  durationFrames: item.durationInFrames,
  position: choice(positions, item.transform?.y ?? 0, 'center'),
  size: choice(sizes, item.props?.fontSize, 'medium'),
  color: choice(colors, item.props?.color, 'white')
});
export function view(doc, meta) {
  const child = getTimeline(doc, meta.child),
    main = getTimeline(doc, meta.main);
  return {
    version: meta.version,
    canUndo: meta.past.length > 0,
    canRedo: meta.future.length > 0,
    totalFrames: framesOf(child),
    fps: 30,
    clips: clipsOf(child).map(item => {
      const asset = assetOf(doc, item.sourceAssetId);
      return {
        id: item.id,
        assetId: asset.id,
        name: asset.name,
        kind: asset.kind,
        startFrame: item.startFrame,
        durationFrames: item.durationInFrames,
        sourceStartFrame: item.srcInFrame ?? 0,
        sourceFrames: asset.kind === 'video' ? asset.durationInFrames : null,
        volume: item.volume ?? 1,
        background: item.backgroundFill ? 'blur' : 'original',
        fit: item.props?.a2Fit ?? 'cover',
        focusX: item.props?.a2FocusX ?? 50,
        focusY: item.props?.a2FocusY ?? 50
      };
    }),
    captions: main.items.filter(item => item.kind === 'text').sort((a, b) => a.startFrame - b.startFrame).map(captionData),
    transitions: (child.transitions ?? []).map(t => ({
      id: t.id,
      incomingId: t.incomingItemId,
      kind: t.type === 'soft-wipe' ? 'wipe' : 'dissolve',
      durationFrames: t.durationInFrames
    }))
  };
}
function replaceTimeline(draft, timeline, patch) {
  const doc = draft.getDoc();
  draft.commands.applyDoc({
    ...doc,
    timelines: doc.timelines.map(t => t.id === timeline.id ? {
      ...t,
      ...patch
    } : t)
  });
}
function reflow(draft, clips, transitions) {
  // A reorder is a simultaneous move. Separate moveItem calls intentionally
  // clamp to existing track gaps and would overwrite or reject adjacent shots.
  let startFrame = 0;
  const items = clips.map(item => {
    const placed = {
      ...item,
      startFrame
    };
    startFrame += item.durationInFrames;
    return placed;
  });
  if (!items.length) throw new EditError('作品至少需要一个片段。');
  if (items.length > 40 || startFrame > 1800) throw new EditError('作品最多可包含 40 个片段，总时长不超过 60 秒。');
  const joins = transitions.flatMap(t => {
    const index = items.findIndex(i => i.id === t.incomingItemId),
      prior = items[index - 1];
    if (!prior) return [];
    const durationInFrames = Math.min(t.durationInFrames, prior.durationInFrames, items[index].durationInFrames);
    return durationInFrames < 2 ? [] : [{
      ...t,
      outgoingItemId: prior.id,
      durationInFrames
    }];
  });
  replaceTimeline(draft, draft.getState(), {
    items,
    transitions: joins
  });
}
function framing(draft, item, fit, focusX = 50, focusY = 50) {
  const state = draft.getState();
  const w = item.width || state.width,
    h = item.height || state.height;
  const contain = Math.min(state.width / w, state.height / h);
  const scale = fit === 'cover' ? Math.max(state.width / w, state.height / h) / contain : 1;
  const x = (50 - focusX) * Math.max(0, w * contain * scale / state.width - 1);
  const y = (50 - focusY) * Math.max(0, h * contain * scale / state.height - 1);
  draft.commands.setItemTransform(item.id, {
    scale,
    x,
    y
  });
  draft.commands.updateItemProps(item.id, {
    a2Fit: fit,
    a2FocusX: focusX,
    a2FocusY: focusY
  });
}
function timing(asset, sourceStartFrame, durationFrames) {
  if (!Number.isInteger(sourceStartFrame) || sourceStartFrame < 0 || !Number.isInteger(durationFrames) || durationFrames < 1 || asset.kind === 'video' && sourceStartFrame + durationFrames > asset.durationInFrames || asset.kind === 'image' && sourceStartFrame !== 0) throw new EditError('片段时长或源入点超出素材范围。');
  return {
    srcInFrame: sourceStartFrame,
    durationInFrames: durationFrames
  };
}
function append(draft, asset, durationFrames, sourceStartFrame = 0) {
  const before = clipsOf(draft.getState());
  const t = timing(asset, sourceStartFrame, durationFrames);
  const id = draft.commands.addMediaItem(asset, {
    startFrame: framesOf(draft.getState()),
    srcInFrame: sourceStartFrame
  });
  const item = draft.getState().items.find(i => i.id === id);
  if (!item) throw new EditError('无法追加此素材。');
  reflow(draft, [...before, {
    ...item,
    ...t
  }], draft.getState().transitions ?? []);
  return item;
}
function captionTrack(draft, c, start, len, exclude) {
  const state = draft.getState();
  const sequenceLane = state.items.find(i => i.kind === 'sequence')?.track ?? c.baseTrack(state, 'video');
  const ids = c.trackIds(state).filter(id => id !== sequenceLane && c.trackKind(state, id) === 'video');
  const lane = ids.find(id => !state.items.some(i => i.id !== exclude && i.track === id && start < i.startFrame + i.durationInFrames && i.startFrame < start + len)) ?? draft.commands.createTrack('video', {
    name: '字幕'
  });
  const current = draft.getState(),
    order = c.trackIds(current);
  // Stable trackOrder is visually top-down. Pin the nested picture below all
  // overlays even when OCC assigns a new track the bottom V1 alias.
  replaceTimeline(draft, current, {
    trackOrder: [...order.filter(id => id !== sequenceLane), sequenceLane]
  });
  return lane;
}
function caption(draft, c, op) {
  const state = draft.getState();
  const existing = state.items.find(i => i.id === op.id && i.kind === 'text');
  if (op.type !== 'caption.add' && !existing) throw new EditError('未找到指定字幕。');
  if (op.type === 'caption.remove') {
    draft.commands.removeItem(existing.id);
    return;
  }
  if (!existing && state.items.filter(i => i.kind === 'text').length >= 80) throw new EditError('作品最多可包含 80 条字幕。');
  const previous = existing ? captionData(existing) : {
    position: 'bottom',
    size: 'medium',
    color: 'white'
  };
  const next = {
    ...previous,
    ...op
  };
  const lane = captionTrack(draft, c, next.startFrame, next.durationFrames, existing?.id);
  const itemId = existing?.id ?? draft.commands.addTextClip({
    track: lane,
    startFrame: next.startFrame,
    durationInFrames: next.durationFrames,
    text: next.text
  });
  if (existing) replaceTimeline(draft, state, {
    items: state.items.map(i => i.id === itemId ? {
      ...i,
      track: lane,
      startFrame: next.startFrame,
      durationInFrames: next.durationFrames
    } : i)
  });
  draft.commands.updateItemProps(itemId, {
    text: next.text,
    color: colors[next.color],
    fontSize: sizes[next.size],
    fontWeight: 700,
    align: 'center'
  });
  draft.commands.setItemTransform(itemId, {
    y: positions[next.position]
  });
}
export async function edit(draft, c, meta, ops, importAsset) {
  const cmd = draft.commands;
  for (const op of ops) {
    if (op.type.startsWith('caption.')) {
      cmd.switchTimeline(meta.main);
      caption(draft, c, op);
      continue;
    }
    cmd.switchTimeline(meta.child);
    const state = draft.getState(),
      clips = clipsOf(state),
      transitions = state.transitions ?? [];
    const id = op.id ?? op.incomingId,
      index = clips.findIndex(i => i.id === id),
      item = clips[index];
    if (op.type !== 'clip.add' && !item) throw new EditError('未找到指定片段。');
    if (op.type === 'clip.add') {
      const asset = await importAsset(op.assetId);
      const added = append(draft, asset, op.durationFrames ?? Math.min(asset.durationInFrames, asset.kind === 'video' ? 1800 : 90));
      framing(draft, added, 'cover');
      continue;
    }
    if (op.type === 'clip.replace') {
      const asset = await importAsset(op.assetId);
      const srcInFrame = op.resetSource || asset.kind === 'image' ? 0 : Math.min(item.srcInFrame ?? 0, Math.max(0, asset.durationInFrames - item.durationInFrames));
      const len = asset.kind === 'video' ? Math.min(item.durationInFrames, asset.durationInFrames - srcInFrame) : item.durationInFrames;
      const next = {
        ...item,
        ...timing(asset, srcInFrame, len),
        sourceAssetId: asset.id,
        src: asset.src,
        kind: asset.kind,
        name: asset.name,
        width: asset.width,
        height: asset.height,
        sourceFilename: asset.sourceFilename,
        sourceRevision: asset.sourceRevision,
        sourceContentHash: asset.sourceContentHash
      };
      clips[index] = next;
      reflow(draft, clips, transitions);
      framing(draft, next, item.props?.a2Fit ?? 'cover', item.props?.a2FocusX, item.props?.a2FocusY);
      continue;
    }
    switch (op.type) {
      case 'clip.fit':
        if (op.fit === 'cover' && item.backgroundFill) cmd.setItemBackgroundFill(id, false);
        framing(draft, item, op.fit, op.focusX ?? item.props?.a2FocusX, op.focusY ?? item.props?.a2FocusY);
        break;
      case 'clip.background':
        if (op.background === 'blur') framing(draft, item, 'contain', item.props?.a2FocusX, item.props?.a2FocusY);
        cmd.setItemBackgroundFill(id, op.background === 'blur');
        break;
      case 'clip.volume':
        if (item.kind !== 'video') throw new EditError('图片没有可调节的原声音量。');
        cmd.setItemVolume(id, op.volume);
        break;
      case 'clip.move':
        if (op.toIndex >= clips.length) throw new EditError('目标片段位置超出范围。');
        clips.splice(index, 1);
        clips.splice(op.toIndex, 0, item);
        reflow(draft, clips, transitions);
        break;
      case 'clip.trim':
        clips[index] = {
          ...item,
          ...timing(assetOf(draft.getDoc(), item.sourceAssetId), op.sourceStartFrame, op.durationFrames)
        };
        reflow(draft, clips, transitions);
        break;
      case 'clip.split':
        {
          if (op.atFrame <= item.startFrame || op.atFrame >= item.startFrame + item.durationInFrames) throw new EditError('拆分点须位于片段内部。');
          cmd.splitItem(id, op.atFrame);
          const parts = clipsOf(draft.getState());
          if (parts.length !== clips.length + 1) throw new EditError('该位置无法拆分。');
          if (item.kind === 'image') for (const [i, p] of parts.entries()) if (p.srcInFrame && p.kind === 'image') parts[i] = {
            ...p,
            srcInFrame: 0
          };
          reflow(draft, parts, transitions);
          break;
        }
      case 'clip.remove':
        reflow(draft, clips.filter(i => i.id !== id), transitions);
        break;
      case 'transition.set':
        {
          const previous = transitions.find(t => t.incomingItemId === id);
          if (op.kind === 'cut') {
            if (previous) cmd.removeTransition(previous.id);
            break;
          }
          if (index < 1) throw new EditError('首个片段之前没有可添加转场的切点。');
          const max = Math.min(clips[index - 1].durationInFrames, item.durationInFrames),
            duration = op.durationFrames ?? Math.min(12, max);
          if (duration < 2 || duration > max) throw new EditError('转场时长须在相邻两个片段的有效时长内。');
          cmd.addTransition(id, op.kind === 'wipe' ? 'soft-wipe' : 'cross-dissolve', duration);
          break;
        }
      default:
        throw new EditError('暂不支持这个剪辑操作。');
    }
  }
  const total = framesOf(getTimeline(draft.getDoc(), meta.child));
  cmd.switchTimeline(meta.main);
  const main = draft.getState();
  if (main.items.some(i => i.kind === 'text' && i.startFrame + i.durationInFrames > total)) throw new EditError('字幕超出成片时长，请在同次编辑中缩短或移除该字幕。');
  const nested = main.items.find(i => i.kind === 'sequence');
  if (nested) replaceTimeline(draft, main, {
    items: main.items.map(i => i.id === nested.id ? {
      ...i,
      durationInFrames: total
    } : i)
  });else {
    const result = cmd.addSequence(meta.child, {
      startFrame: 0,
      sourceDurationInFrames: total
    });
    if (!result.ok) throw new Error(result.error);
  }
}
export async function seedTimeline(draft, c, seed, meta, importAsset) {
  if (!seed.clips.length) throw new EditError('请先向作品添加一个片段。');
  const cmd = draft.commands;
  meta.main = draft.getDoc().activeTimelineId;
  cmd.renameTimeline(meta.main, '成片');
  meta.child = cmd.createTimeline({
    name: '分镜',
    fit: 'contain',
    activate: true
  });
  const captions = [];
  for (const clip of seed.clips) {
    const start = framesOf(draft.getState()),
      asset = await importAsset(clip.asset.id);
    // Legacy A2 generation sometimes counted AAC mux padding as video.
    // Restrict migrated shots to actual visual frames; new edits stay strict.
    const available = asset.durationInFrames - clip.startFrame;
    const len = asset.kind === 'video' ? Math.min(clip.durationFrames, available) : clip.durationFrames;
    const item = append(draft, asset, len, clip.startFrame);
    framing(draft, item, clip.fit ?? 'cover', clip.focusX, clip.focusY);
    if (clip.muted && asset.kind === 'video') cmd.setItemVolume(item.id, 0);
    if (clip.text?.trim()) captions.push({
      type: 'caption.add',
      text: clip.text,
      startFrame: start,
      durationFrames: len,
      position: clip.textStyle === 'title' ? 'center' : 'bottom',
      size: clip.textStyle === 'title' ? 'large' : 'medium'
    });
  }
  // Place the child first, reserving the bottom video lane before creating text.
  await edit(draft, c, meta, [], importAsset);
  await edit(draft, c, meta, captions, importAsset);
}
