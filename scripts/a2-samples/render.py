"""通过固定版 OpenChatCut CLI 将内部镜头清单装配为可复用工程并离线导出。"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

PIN = '72ddb3300cda4ed31cbd0bccbfc94fb29b8cffca'
HERE = Path(__file__).resolve().parent
PUBLIC = HERE.parent.parent / 'public' / 'a2'


def render_sample(sample: dict, recipe: dict, args: argparse.Namespace, stage: Path) -> dict:
    """导入素材并创建实际时间线，核验成片后再更新发布资源。"""
    sid = sample['id']
    if not re.fullmatch(r'[a-z0-9-]+', sid):
        raise ValueError(f'无效的样片 ID：{sid}')
    env = dict(os.environ, AGENT_IMPORT_ROOTS=str(args.assets))
    env.setdefault('CC_BROWSER_EXECUTABLE', shutil.which('chromium') or '')
    env.setdefault('OPENCHATCUT_RENDER_CONCURRENCY', '2')

    def occ(*parts: str) -> dict:
        """调用原生 CLI，保留错误与退出码。"""
        cmd = ['npm','run','--silent','occ','--',*parts,'--data-dir',str(args.library),'--json']
        result = subprocess.run(cmd,env=env,cwd=args.occ,text=True,stdout=subprocess.PIPE,check=True)
        return json.loads(result.stdout)

    fps = recipe['fps']
    width, height = recipe['width'], recipe['height']
    project = occ('project','new',f'A2 · {sample["name"]}','--size',f'{width}x{height}','--fps',str(fps))
    project_id = project['id']
    sources: dict[str, Path] = {}
    for shot in sample['shots']:
        key = shot['asset']
        source = (args.assets / recipe['assets'][key]).resolve()
        if not source.is_relative_to(args.assets) or not source.is_file():
            raise ValueError(f'素材无效：{key}')
        sources[key] = source
    imported = occ('tools','call','import_assets','--args',json.dumps({
        'paths':[str(s) for s in sources.values()]
    }),'--project',project_id,'--apply')['ops'][0]['result']
    if not imported.get('ok') or imported.get('errors'):
        raise ValueError(f'导入未完成：{imported}')
    by_name = {asset['name']:asset for asset in imported['imported']}
    if len({path.name for path in sources.values()}) != len(sources):
        raise ValueError('镜头清单内的源素材文件名须唯一')
    frames = 0
    adds: list[dict] = []
    for shot in sample['shots']:
        asset = by_name[sources[shot['asset']].name]
        length = round(shot['seconds'] * fps)
        if length <= 0:
            raise ValueError('镜头须至少占用一帧')
        clip = {'type':asset['kind'],'assetId':asset['id'],'track':'V1','fromFrame':frames}
        if asset['kind'] == 'video':
            clip.update(sourceStartFrame=round(shot.get('inSeconds',0)*fps),sourceDurationInFrames=length)
        elif asset['kind'] == 'image':
            clip.update(durationInFrames=length)
        else:
            raise ValueError(f'镜头素材类型无效：{asset["kind"]}')
        adds.append(clip)
        frames += length
    ops = []
    if sample.get('caption'):
        ops.append({'tool':'edit_track','args':{'action':'create','json':json.dumps({'trackType':'video','name':'标题'})}})
        adds.append({'type':'text','text':sample['caption'],'track':'V2','fromFrame':0,
                     'durationInFrames':frames,'fontSize':45,'color':'#ffffff','fontWeight':700})
    ops.append({'tool':'edit_item','args':{'adds':adds}})
    operations_file = stage / f'{sid}.json'
    operations_file.write_text(json.dumps(ops,ensure_ascii=False))
    edit = occ('edit','--ops','@'+str(operations_file),'--project',project_id,'--apply')
    if not edit.get('applied') or any(not op['result'].get('ok') for op in edit['ops']):
        raise ValueError(f'时间线编辑未完成：{edit}')
    doc = occ('project','show',project_id,'--doc')['doc']
    timeline = next(t for t in doc['timelines'] if t['id'] == doc['activeTimelineId'])
    out_file = stage / f'{sid}.mp4'
    occ('render',project_id,'--timeline',timeline['id'],'--codec','h264',
                 '--resolution','720p','--out',str(out_file),'--quiet')
    if recipe.get('silent'):
        # 静态插画样片无需上游默认添加的静音 AAC 轨，避免音频填充延长播放器时长。
        compact = stage / f'{sid}.web.mp4'
        subprocess.run(['ffmpeg','-loglevel','error','-y','-i',str(out_file),'-map','0:v:0',
                        '-c:v','copy','-an','-movflags','+faststart',str(compact)],check=True)
        os.replace(compact, out_file)
    media = json.loads(subprocess.check_output(['ffprobe','-v','error','-select_streams','v:0',
        '-show_entries','stream=codec_name,width,height,nb_frames,pix_fmt','-of','json',str(out_file)]))['streams'][0]
    if (media['codec_name'],media['width'],media['height'],int(media['nb_frames'])) != ('h264',width,height,frames):
        raise ValueError(f'成片规格与母版不符：{media}，期望 {frames} 帧')
    poster = stage / f'{sid}.webp'
    subprocess.run(['ffmpeg','-loglevel','error','-y','-i',str(out_file),'-frames:v','1',
                    '-vf','scale=360:640','-quality','86',str(poster)],check=True)
    os.replace(out_file,args.output / out_file.name)
    os.replace(poster,args.output / poster.name)
    return {'id':sid,'name':sample['name'],'projectId':project_id,'timelineId':timeline['id'],
            'frames':frames,'seconds':frames/fps,'bytes':(args.output / out_file.name).stat().st_size}


def main() -> None:
    """处理运营命令行参数并保存当前版本可继续编辑的工程索引。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--occ',type=Path,default=Path.home()/'openchatcut-a2')
    parser.add_argument('--library',type=Path,default=Path.home()/'.local/share/a2-occ-samples')
    parser.add_argument('--recipe',type=Path,default=HERE.parents[1]/'src/config/a2-scenes.json')
    parser.add_argument('--assets',type=Path,default=PUBLIC)
    parser.add_argument('--output',type=Path,default=PUBLIC)
    args = parser.parse_args()
    for field in ('occ','library','recipe','assets','output'):
        setattr(args,field,getattr(args,field).resolve())
    if subprocess.check_output(['git','rev-parse','HEAD'],cwd=args.occ,text=True).strip() != PIN:
        parser.error(f'此命令使用的 OpenChatCut 提交为 {PIN}')
    recipe = json.loads(args.recipe.read_text())
    args.output.mkdir(parents=True,exist_ok=True)
    args.library.mkdir(parents=True,exist_ok=True)
    results = []
    # 默认发布目录位于仓库 public 下，中间工程命令留在仓库非公开部分。
    stage_parent = PUBLIC.parent.parent if args.output.is_relative_to(PUBLIC.parent) else args.output.parent
    with tempfile.TemporaryDirectory(prefix='.a2-stage-',dir=stage_parent) as temp:
        for sample in recipe['samples']:
            entry = render_sample(sample,recipe,args,Path(temp))
            results.append(entry)
            print(json.dumps(entry,ensure_ascii=False),flush=True)
    # 内部 ID 仅写入制作资料库，不暴露在顾客页面。
    (args.library/'a2-samples.json').write_text(json.dumps(results,ensure_ascii=False,indent=2)+'\n')


if __name__ == '__main__':
    main()
