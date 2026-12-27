/** 每件作品持有独立的进程锁。仅使用私有目录运行剪辑引擎和渲染器。 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { edit, EditError, seedTimeline, view } from './timeline.mjs';
process.umask(0o077);
const exec = promisify(execFile);
const dir = resolve(process.argv[2]);
const headPath = join(dir, 'head.json');
const uploads = join(dir, 'store', 'media', 'uploads');
const native = relative => import(pathToFileURL(join(process.cwd(), relative)).href);
const input = [];
for await (const chunk of process.stdin) input.push(chunk);
const req = JSON.parse(Buffer.concat(input).toString());
const projectOptions = name => ({
  name,
  width: 720,
  height: 1280,
  fps: 30
});
const copy = (from, to) => copyFile(from, to, constants.COPYFILE_FICLONE);
const present = async p => {
  try {
    await stat(p);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
};
async function saveHead(head) {
  const tmp = headPath + '.' + randomUUID() + '.tmp';
  const fd = await open(tmp, 'wx', 0o600);
  try {
    await fd.writeFile(JSON.stringify(head));
    await fd.sync();
  } finally {
    await fd.close();
  }
  await rename(tmp, headPath);
  const folder = await open(dir, 'r');
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}
async function probeAsset(input) {
  const {
    stdout
  } = await exec('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name,duration,nb_frames,avg_frame_rate:format=duration', '-of', 'json', input.path], {
    timeout: 15000,
    maxBuffer: 32768
  });
  const metadata = JSON.parse(stdout),
    stream = metadata.streams?.[0];
  if (!stream?.width || !stream?.height) throw new EditError('素材没有可用画面。');
  const ext = input.kind === 'video' ? 'mp4' : {
    mjpeg: 'jpg',
    png: 'png',
    webp: 'webp',
    av1: 'avif'
  }[stream.codec_name];
  if (!ext) throw new EditError('不支持此图片格式。');
  const secs = Number(stream.duration ?? metadata.format?.duration);
  const [num, den] = String(stream.avg_frame_rate).split('/').map(Number);
  const frames = Number(stream.nb_frames);
  const durationInFrames = input.kind === 'image' ? 90 : Number.isInteger(frames) && frames > 0 && num / den === 30 ? frames : Math.round(secs * 30);
  if (!Number.isSafeInteger(durationInFrames) || durationInFrames < 1) throw new EditError('无法读取素材时长。');
  const name = createHash('sha256').update(input.id).digest('hex') + '.' + ext;
  return {
    id: input.id,
    name: input.name,
    kind: input.kind,
    src: '/media/uploads/' + name,
    sourceFilename: input.name,
    width: stream.width,
    height: stream.height,
    durationInFrames
  };
}
function importer(draft, inputs) {
  return async id => {
    const current = draft.getDoc().assets.find(a => a.id === id);
    if (current) return current;
    const input = inputs.find(a => a.id === id);
    if (!input) throw new EditError('素材不可用，请从当前素材库重新选择。', 404);
    const asset = await probeAsset(input),
      target = join(uploads, basename(asset.src));
    if (!(await present(target))) {
      const tmp = target + '.' + randomUUID() + '.part';
      try {
        await copy(input.path, tmp);
        await rename(tmp, target);
      } finally {
        await rm(tmp, {
          force: true
        });
      }
    }
    draft.commands.addAsset(asset, 30);
    return asset;
  };
}
// Document, media and rendered file names written into the native store are
// private, relative upload URLs. Copying a project never copies provider paths.
function activeAssets(doc) {
  const used = new Set(doc.timelines.flatMap(t => t.items.map(i => i.sourceAssetId).filter(Boolean)));
  return {
    ...doc,
    assets: doc.assets.filter(a => used.has(a.id))
  };
}
function nativeMedia(asset) {
  const name = basename(asset.src);
  if (!/^[a-f0-9]{64}\.(?:mp4|jpg|png|webp|avif)$/.test(name) || asset.src !== '/media/uploads/' + name) throw new Error('Invalid stored media source');
  return name;
}
async function run() {
  const pkg = JSON.parse(await readFile(join(process.cwd(), 'package.json'), 'utf8'));
  if (pkg.name !== 'openchatcut' || pkg.version !== '0.2.17') throw new EditError('剪辑引擎版本不匹配，请联系管理员。', 503);
  if (process.env.OPENCHATCUT_DATA_DIR !== join(dir, 'store') || !process.env.OPENCHATCUT_DEV_PROFILE_ID) throw new Error('Private profile required');
  const [{
    makeDraft
  }, core, api, store] = await Promise.all([native('src/editor/store.ts'), native('src/editor/timelineTypes.ts'), native('cli/store.ts'), native('server/plugins/project-store.ts')]);
  const c = {
    baseTrack: core.defaultTrackId,
    trackIds: core.timelineTrackIds,
    trackKind: core.trackKind
  };
  await mkdir(uploads, {
    recursive: true,
    mode: 0o700
  });
  const tempDir = join(dir, 'tmp');
  await mkdir(tempDir, {
    recursive: true,
    mode: 0o700
  });
  // An interrupted render may leave a webpack bundle or Chromium scratch
  // directory. The exclusive work lock guarantees no active render uses it.
  for (const name of await readdir(tempDir)) if (name.startsWith('render-job-')) await rm(join(tempDir, name), {
    recursive: true,
    force: true
  });
  let head = (await present(headPath)) ? JSON.parse(await readFile(headPath, 'utf8')) : null;
  let doc = head ? await api.readProjectDoc(head.project) : null;
  if (head && req.baseVersion !== undefined && req.baseVersion !== head.version) throw new EditError('作品已有新版本，请刷新后重试。', 409);
  const clean = async () => {
    const published = (await present(headPath)) ? JSON.parse(await readFile(headPath, 'utf8')) : null;
    const live = new Set(published ? [published.project, ...published.past, ...published.future] : []);
    const files = new Set();
    for (const p of await api.listProjects()) {
      if (!live.has(p.id)) {
        await store.deleteStoredEntry('project:' + p.id);
        continue;
      }
      const saved = await api.readProjectDoc(p.id);
      for (const a of saved.assets) files.add(nativeMedia(a));
    }
    for (const f of await readdir(uploads, {
      withFileTypes: true
    })) if (f.isFile() && !files.has(f.name)) await rm(join(uploads, f.name));
    const renderDir = join(dir, 'renders');
    if (await present(renderDir)) for (const f of await readdir(renderDir)) if (!f.startsWith(head?.project + '-')) await rm(join(renderDir, f), {
      force: true
    });
  };
  if (req.action === 'open' && head) return view(doc, head);
  if (req.action === 'read' && head) return view(doc, head);
  if (!head && !['open', 'restore'].includes(req.action)) throw new EditError('找不到剪辑工程。', 404);
  if (req.action === 'restore' && head) throw new EditError('目标工程已存在。', 409);
  if (req.action === 'render') {
    const target = join(dir, 'renders', head.project + (req.preview ? '-480.mp4' : '-720.mp4'));
    if (!(await present(target))) {
      await mkdir(join(dir, 'renders'), {
        recursive: true
      });
      const total = view(doc, head).totalFrames;
      // Chromium opens Unix sockets below TMPDIR. The A2 owner/work path
      // can exceed Linux's sun_path limit, so use the caller's short /tmp dir.
      const renderTemp = await mkdtemp(join(dirname(req.resultFile), 'r-'));
      try {
        // macOS 发行包预先编译渲染网页。每个任务独占素材链接，避免并发改写或污染安装目录。
        const source = join(process.cwd(), 'plaza-render');
        const bundle = join(renderTemp, 'bundle');
        const prebuilt = await present(join(source, 'index.html'));
        if (prebuilt) {
          await mkdir(join(bundle, 'media'), { recursive: true });
          // 目录需按用户权限新建，避免继承只读安装目录的模式而无法写入、清理任务素材。
          for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
            const file = join(entry.parentPath, entry.name);
            const output = join(bundle, relative(source, file));
            if (entry.isDirectory()) await mkdir(output, { recursive: true });
            else if (entry.isFile()) await copy(file, output);
          }
        }
        await exec(process.execPath, ['--import', 'tsx', 'cli/main.ts', 'render', head.project, '--out', target, '--resolution', req.preview ? '480p' : '720p', '--from', '0f', '--to', total + 'f', '--fps', '30', '--codec', 'h264', '--quiet'], {
          cwd: process.cwd(),
          env: {
            ...process.env,
            ...(prebuilt ? { CC_REMOTION_BUNDLE: bundle } : {}),
            TMPDIR: renderTemp,
            XDG_RUNTIME_DIR: renderTemp,
            HOME: renderTemp
          },
          timeout: 290000,
          maxBuffer: 2097152
        });
      } finally {
        await rm(renderTemp, {
          recursive: true,
          force: true
        });
      }
    }
    // The caller owns a disposable independent file, so a concurrent edit
    // pruning an obsolete render cannot race the response's read.
    await copy(target, req.resultFile);
    return true;
  }
  if (req.action === 'bundle') {
    const selected = activeAssets(doc);
    for (const a of selected.assets) {
      const f = nativeMedia(a);
      await copy(join(uploads, f), join(req.bundle, f));
    }
    await writeFile(join(req.bundle, 'project.json'), JSON.stringify({
      doc: selected,
      name: head.name,
      main: head.main,
      child: head.child
    }));
    return true;
  }
  try {
    if (req.action === 'open' || req.action === 'restore') {
      if (head) throw new EditError('目标工程已存在。', 409);
      const pack = req.action === 'restore' ? JSON.parse(await readFile(join(req.bundle, 'project.json'), 'utf8')) : null;
      const name = pack?.name ?? req.seed.name;
      const project = await api.createProject(projectOptions(name));
      const next = {
        version: 1,
        project: project.id,
        name,
        main: pack?.main,
        child: pack?.child,
        past: [],
        future: []
      };
      if (pack) {
        doc = pack.doc;
        for (const a of doc.assets) {
          const f = nativeMedia(a);
          await copy(join(req.bundle, f), join(uploads, f));
        }
      } else {
        const draft = makeDraft(await api.readProjectDoc(project.id));
        await seedTimeline(draft, c, req.seed, next, importer(draft, req.seed.clips.map(clip => clip.asset)));
        doc = draft.getDoc();
      }
      await store.setStoredEntry('project:' + project.id, doc);
      await saveHead(next);
      head = next;
    } else if (req.action === 'edit') {
      const draft = makeDraft(doc);
      await edit(draft, c, head, req.operations, importer(draft, req.assets ?? []));
      const selected = activeAssets(draft.getDoc());
      const project = await api.createProject(projectOptions(head.name));
      await store.setStoredEntry('project:' + project.id, selected);
      const next = {
        ...head,
        project: project.id,
        version: head.version + 1,
        past: [...head.past, head.project].slice(-20),
        future: []
      };
      await saveHead(next);
      head = next;
      doc = selected;
    } else if (req.action === 'undo' || req.action === 'redo') {
      const undo = req.action === 'undo',
        from = undo ? 'past' : 'future',
        to = undo ? 'future' : 'past';
      const previous = head[from].at(-1);
      if (!previous) throw new EditError(undo ? '没有可撤销的编辑。' : '没有可重做的编辑。', 409);
      const next = {
        ...head,
        project: previous,
        version: head.version + 1,
        [from]: head[from].slice(0, -1),
        [to]: [...head[to], head.project]
      };
      doc = await api.readProjectDoc(previous);
      if (req.allowedAssetIds) {
        const allowed = new Set(req.allowedAssetIds);
        if (activeAssets(doc).assets.some(asset => !allowed.has(asset.id))) throw new EditError('该版本包含已不可用的素材，无法恢复。', 403);
      }
      await saveHead(next);
      head = next;
    } else throw new Error('Unknown private project action');
    return view(doc, head);
  } finally {
    // Old immutable native snapshots can only be removed after publishing the
    // pointer. A killed worker leaves at most unreachable private files.
    await clean().catch(error => console.error('private project cleanup:', error.message));
  }
}
try {
  const value = await run();
  process.stdout.write(JSON.stringify({
    ok: true,
    value
  }));
} catch (error) {
  if (!(error instanceof EditError)) console.error(error.stderr ?? error.stack ?? error);
  process.stdout.write(JSON.stringify({
    ok: false,
    status: error instanceof EditError ? error.status : 500,
    error: error instanceof EditError ? error.message : '剪辑引擎执行失败，请稍后重试。'
  }));
}
